import { TelegramClient, User } from "@mtcute/node";
import { createInterface, Interface } from "readline/promises";
import { stdin as input, stdout as output } from "process";
import qr from "qrcode-terminal";
import type { GenerationContext } from "./generationContext";
import { logger } from "@utils/logger";
import { withRetry } from "@utils/asyncHelpers";
import { canPromptInteractiveLogin } from "./versionSwitchProgress";
export { canPromptInteractiveLogin } from "./versionSwitchProgress";
import type { ClientInternals } from "./clientInternals";

/** 检查错误是否为 current_user 数据损坏导致的 RangeError */
function isCorruptedCurrentUserError(e: unknown): boolean {
  return e instanceof RangeError && /Offset is outside the bounds of the DataView/i.test(e.message);
}

/** 清理损坏的 current_user 存储，使后续 _prepare 能正常通过 */
async function clearCorruptedCurrentUser(client: TelegramClient): Promise<void> {
  try {
    await client.storage.self.store(null);
    logger.warn("[loginManager] Cleared corrupted current_user from storage");
  } catch {
    /* ignore - best effort cleanup */
  }
}

/** Installs a process SIGINT guard that exits cleanly during interactive login.
 *  readline.createInterface captures stdin in raw mode and intercepts SIGINT
 *  as a line-editing event; without this handler ctrl+c does nothing. */
function installLoginSigintGuard(): () => void {
  const handler = () => {
    logger.warn("\n⏹ Login aborted (SIGINT).");
    process.exit(130);
  };
  process.on("SIGINT", handler);
  return () => process.removeListener("SIGINT", handler);
}

/**
 * Native mtcute login manager.
 *
 * mtcute persists session state in its SQLite storage (session.db), so there
 * is NO StringSession concept and no manual session save/load — the storage
 * handles auth keys / DC / peer cache transparently. mtcute's `client.start()`
 * also bundles the entire interactive login flow (phone + code + 2FA + QR),
 * which replaces the hand-rolled gramjs QR polling loop.
 *
 * The legacy `config.json.session` (a gramjs/teleproto StringSession) is
 * offline-convertible via `@mtcute/convert` during `.switch go`
 * (`versionSwitchSessionConvert.ts`). Interactive `client.start()` remains
 * for first-run when no session exists at all.
 */

let rl: Interface | null = null;

function getReadlineInterface(): Interface {
  if (!rl) {
    rl = createInterface({ input, output });
    // readline in raw mode intercepts SIGINT; listen and exit cleanly
    rl.on("SIGINT", () => {
      logger.warn("\n⏹ Login aborted (SIGINT).");
      rl?.close();
      process.exit(130);
    });
  }
  return rl;
}

function closeReadlineInterface(): void {
  if (rl) {
    rl.close();
    rl = null;
  }
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string") return new Error(reason);
  return new Error("Login operation aborted");
}

function throwIfAborted(lifecycle?: GenerationContext): void {
  if (lifecycle?.signal.aborted) {
    throw abortError(lifecycle.signal.reason);
  }
}

async function getUserInput(prompt: string, lifecycle?: GenerationContext): Promise<string> {
  throwIfAborted(lifecycle);
  const readline = getReadlineInterface();
  if (!lifecycle) {
    return await readline.question(prompt);
  }

  return await lifecycle.runTask(async (signal) => {
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const dispose = lifecycle.trackDisposable(() => closeReadlineInterface(), {
        label: "login:readline-question",
      });

      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        void Promise.resolve(dispose()).catch((error) => {
          logger.error("[LOGIN] Readline cleanup failed:", error);
        });
        callback();
      };

      const onAbort = (): void => {
        finish(() => reject(abortError(signal.reason)));
      };

      signal.addEventListener("abort", onAbort, { once: true });
      readline.question(prompt).then(
        (answer) => finish(() => resolve(answer)),
        (error: unknown) => finish(() => reject(error))
      );

      if (signal.aborted) {
        onAbort();
      }
    });
  }, { label: "login:readline-question" });
}

/**
 * Initialize / authorize the mtcute client.
 *
 * mtcute's `client.start()` is idempotent: if session.db already holds a valid
 * authorization it returns the existing user without prompting. Otherwise it
 * drives the interactive login flow (QR first if the user opts in, else phone).
 */
export async function initializeClientSession(
  client: TelegramClient,
  lifecycle?: GenerationContext
): Promise<{ meId?: string }> {
  logger.info("Connecting to Telegram...");
  throwIfAborted(lifecycle);

  // Fast path: if storage already has a valid session, start() will reuse it
  // and start the updates loop automatically (no interactive prompts).
  const startParams = lifecycle?.signal ? { abortSignal: lifecycle.signal } : {};
  let lastError: unknown = null;
  try {
    const me = await withRetry(
      () => client.start(startParams),
      {
        maxRetries: 3,
        baseDelayMs: 5000,
        label: "mtcute:client.start",
      }
    );
    if (me) {
      logger.info(`✅ Existing session detected. Logged in as ${me.displayName}.`);
      closeReadlineInterface();
      return { meId: me.id ? String(me.id) : undefined };
    }
  } catch (e: unknown) {
    lastError = e;
    // 根因：current_user 数据损坏（单字节 \x01）导致 _prepare 阶段 RangeError
    // 清理后可直接进入交互式登录流程
    if (isCorruptedCurrentUserError(e)) {
      logger.warn("[loginManager] Detected corrupted current_user, clearing and retrying...");
      await clearCorruptedCurrentUser(client);
      // 单次重试，不再走 withRetry 避免过长等待
      try {
        const me = await client.start(startParams);
        if (me) {
          logger.info(`✅ Login after cleanup: ${me.displayName}.`);
          closeReadlineInterface();
          return { meId: me.id ? String(me.id) : undefined };
        }
      } catch (e2: unknown) {
        lastError = e2;
        logger.error("[loginManager] Retry after cleanup failed:", e2);
      }
    } else {
      logger.error("[loginManager] operation failed:", e);
    }
  }

  throwIfAborted(lifecycle);
  // Never block on readline stdin under PM2 (nobody can answer -> fake online hang).
  if (!canPromptInteractiveLogin(process.stdin.isTTY)) {
    const detail = lastError
      ? lastError instanceof Error
        ? lastError.message
        : String(lastError)
      : "unknown";
    throw new Error(
      `mtcute 会话未授权或登录失败（非交互模式不进入验证码登录）: ${detail}`,
    );
  }
  const useQr = await getUserInput("Use QR code login? [y/N]: ", lifecycle);
  const wantQr = useQr.trim().toLowerCase() === "y";

  let me: User;

  if (wantQr) {
    // mtcute start() drives QR login when qrCodeHandler is provided and phone
    // is omitted. It still accepts a password callback for 2FA after scan.
    me = await withRetry(
      () => client.start({
        qrCodeHandler: (url: string, expires: Date) => {
          logger.info("\nScan this QR code using Telegram:");
          logger.info("Settings → Devices → Link Desktop Device\n");
          qr.generate(url, { small: true });
          const remaining = Math.max(0, Math.ceil((expires.getTime() - Date.now()) / 1000));
          logger.info(`(QR expires in ~${remaining}s, will refresh automatically)`);
        },
        password: async () => await getUserInput("Enter 2FA password (if any): ", lifecycle),
      }),
      {
        maxRetries: 3,
        baseDelayMs: 5000,
        label: "mtcute:client.start:qr",
      }
    );
  } else {
    logger.info("Phone login...");
    me = await withRetry(
      () => client.start({
        phone: async () => await getUserInput("Enter phone number (+86...): ", lifecycle),
        code: async () => await getUserInput("Enter the verification code: ", lifecycle),
        password: async () => await getUserInput("Enter 2FA password (if any): ", lifecycle),
        invalidCodeCallback: (type) => {
          logger.warn(`❌ Invalid ${type}, please try again.`);
        },
      }),
      {
        maxRetries: 3,
        baseDelayMs: 5000,
        label: "mtcute:client.start:phone",
      }
    );
  }

  throwIfAborted(lifecycle);
  logger.info(`✅ Login completed as ${me.displayName}. Session saved to storage.`);
  closeReadlineInterface();
  return { meId: me.id ? String(me.id) : undefined };
}

export async function login(): Promise<void> {
  const { startRuntime } = require("./runtimeAccess") as typeof import("./runtimeAccess");
  await startRuntime();
}
