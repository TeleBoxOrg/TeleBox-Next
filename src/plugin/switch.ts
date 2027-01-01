/**
 * 版本切换插件 (mtcute native)
 *
 * 命令：
 *   .switch go       — 切到另一个版本（session 直转，不重新登录）
 *   .switch status   — 查看状态
 *
 * 两边互切都用 go；不需要 revert。
 * Session：@mtcute/convert 离线互转。
 * 插件：目标版本有的会安装并合并配置；没有的会归档保存。
 */
import { Plugin } from "@utils/pluginBase";
import type { MessageContext } from "@mtcute/dispatcher";
import { getPrefixes } from "@utils/prefixes";
import {
  loadSwitchState,
  saveSwitchState,
  DEFAULT_SWITCH_HOME,
} from "@utils/versionSwitchState";
import type { TeleBoxVersion } from "@utils/versionSwitchState";
import fs from "fs";
import path from "path";
import {
  resolveRepoRoot,
  spawnTsxDetached,
} from "@utils/versionSwitchPaths";
import { markSwitchInProgress, clearSwitchInProgress, 
  readProgressSnapshot,
  clearProgressSnapshot,
  clearRuntimeReadyMarker,
  isSwitchInProgress,
} from "@utils/versionSwitchProgress";
import { thtml as html } from "@mtcute/html-parser";
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

const EMOJI: Record<string, string> = {
  teleproto: "🟦",
  mtcute: "🟧",
};

function label(v: TeleBoxVersion): string {
  return v === "teleproto" ? "TeleBox" : "TeleBox-Next";
}

function detectCurrentVersion(): TeleBoxVersion {
  return "mtcute";
}

function hasMtcuteNativeSession(): boolean {
  try {
    const root = resolveRepoRoot("mtcute");
    const configPath = path.join(root, "config.json");
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        _switchSessionPath?: string;
      };
      if (
        typeof config._switchSessionPath === "string" &&
        config._switchSessionPath &&
        fs.existsSync(config._switchSessionPath)
      ) {
        return true;
      }
    }
    return fs.existsSync(path.join(root, "session.db"));
  } catch {
    return false;
  }
}

const T = {
  help: () =>
    [
      `🔄 版本切换`,
      ``,
      `在 TeleBox 和 TeleBox-Next 之间切换。`,
      `session 直接转换，不用重新登录。`,
      `两版默认放在同级目录：telebox 与 telebox-next（或 telebox-classic）。`,
      `也兼容嵌套布局：telebox/telebox-classic 与 telebox/telebox-next。`,
      ``,
      `两个子命令：`,
      ``,
      `1. <code>${mainPrefix}switch go</code>`,
      `• 立刻切到另一个版本`,
      `• 自动：转换 session → 同步插件/配置 → 重启目标版本`,
      `• 另一边没有的插件会归档到本机，不会丢`,
      `• bot 会短暂离线几秒，完成后本条消息会更新`,
      ``,
      `2. <code>${mainPrefix}switch status</code>`,
      `• 查看当前运行的是哪个版本`,
      `• 显示另一边版本名称`,
      `• 不切换，只看状态`,
      ``,
      `再切回去：再发一次 <code>${mainPrefix}switch go</code> 即可。`,
    ].join("\n"),

  status: (state: ReturnType<typeof loadSwitchState>) => {
    const current = detectCurrentVersion();
    const other: TeleBoxVersion = current === "teleproto" ? "mtcute" : "teleproto";
    const lines = [
      `📊 版本状态`,
      ``,
      `当前运行： ${EMOJI[current]} ${label(current)}`,
      `另一边： ${EMOJI[other]} ${label(other)}`,
      ``,
      `切过去：<code>${mainPrefix}switch go</code>`,
      `再看状态：<code>${mainPrefix}switch status</code>`,
    ];
    if (state.activeVersion) {
      lines.push(
        ``,
        `上次切换到：${EMOJI[state.activeVersion]} ${label(state.activeVersion)}`,
      );
    }
    return lines.join("\n");
  },

  goSwitching: (target: TeleBoxVersion) =>
    [
      `🚀 正在切换到 ${EMOJI[target]} ${label(target)}`,
      ``,
      `本条消息会实时更新每一步进度：`,
      `• 转换 session（不重新登录）`,
      `• 同步插件 / 归档 / 合并配置`,
      `• 停止当前版本 → 启动目标版本`,
      ``,
      `切换过程中 bot 会短暂离线，进度仍会继续更新。`,
    ].join("\n"),

  goNoSourceSession: () =>
    [
      `❌ 当前没有可用的 session`,
      ``,
      `请先正常登录 mtcute，再发 <code>${mainPrefix}switch go</code>。`,
    ].join("\n"),

  legacyRemoved: () =>
    [
      `ℹ️ 现在只有两个命令：`,
      ``,
      `<code>${mainPrefix}switch go</code> — 切到另一个版本`,
      `<code>${mainPrefix}switch status</code> — 查看状态`,
      ``,
      `不用 login / code / pwd / revert。`,
    ].join("\n"),

  unknownSub: (sub: string) =>
    `不知道 <code>${htmlEscape(sub)}</code> 是什么命令。\n\n` + T.help(),
};

function spawnController(source: TeleBoxVersion, target: TeleBoxVersion): void {
  // Run controller from SOURCE edition (always installed + deps ready).
  // Target may not exist yet — controller prepares it with live progress.
  // Never spawn bare "npx" (ENOENT under PM2).
  const repoRoot = resolveRepoRoot(source);
  const logDir = DEFAULT_SWITCH_HOME;
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, "controller.log");
  const logFd = fs.openSync(logPath, "a");
  fs.writeSync(
    logFd,
    `\n==== switch ${source} → ${target} @ ${new Date().toISOString()} ====\n`,
  );
  const child = spawnTsxDetached(
    repoRoot,
    path.join(repoRoot, "src", "utils", "versionSwitchController.ts"),
    {
      cwd: repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        SWITCH_SKIP_LOGIN: "0",
        SWITCH_SOURCE: source,
        SWITCH_TARGET: target,
        SWITCH_CONTROLLER_PID_FILE: path.join(logDir, "controller.pid"),
        TELEBOX_NON_INTERACTIVE: "1",
      },
    },
  );
  let logClosed = false;
  const closeLogFd = (): void => {
    if (logClosed) return;
    logClosed = true;
    try {
      fs.closeSync(logFd);
    } catch {
      /* ignore */
    }
  };
  child.once("exit", closeLogFd);
  child.once("error", closeLogFd);
  // Detach fully: parent must not wait; real controller PID is written by
  // double-fork bootstrap (to SWITCH_CONTROLLER_PID_FILE) and by controller.
  child.unref();
  console.log(`[switch] controller bootstrap spawned log=${logPath} (double-fork out-of-tree)`);
}

const plugin = new (class extends Plugin {
  name = "switch";
  description = "版本切换：.switch go 直切另一版本（session 转换，插件配置迁移）";

  cmdHandlers: Record<string, (msg: MessageContext) => Promise<void>> = {
    switch: async (msg) => {
      const text = msg.text || "";
      const parts = text.split(/\s+/);
      const sub = (parts[1] || "").toLowerCase();

      if (!sub || sub === "help") {
        await msg.edit({ text: html(T.help()) });
        return;
      }
      if (sub === "status") {
        await msg.edit({ text: html(T.status(loadSwitchState(DEFAULT_SWITCH_HOME))) });
        return;
      }
      if (
        sub === "login" ||
        sub === "code" ||
        sub === "pwd" ||
        sub === "password" ||
        sub === "revert"
      ) {
        await msg.edit({ text: html(T.legacyRemoved()) });
        return;
      }
      if (sub === "go") {
        await this.handleGo(msg);
        return;
      }
      await msg.edit({ text: html(T.unknownSub(sub)) });
    },
  };

  private async handleGo(msg: MessageContext): Promise<void> {
    // Prevent multiple simultaneous switches
    if (isSwitchInProgress(DEFAULT_SWITCH_HOME)) {
      await msg.edit({ text: "⚠️ 版本切换已在进行中，请等待完成后再试。" });
      return;
    }

    const current = detectCurrentVersion();
    const target: TeleBoxVersion = current === "teleproto" ? "mtcute" : "teleproto";
    const state = loadSwitchState(DEFAULT_SWITCH_HOME);

    if (!hasMtcuteNativeSession()) {
      await msg.edit({ text: html(T.goNoSourceSession()) });
      return;
    }

    await msg.edit({ text: T.goSwitching(target) });
    const chatId = Number(msg.chat?.id ?? (msg as { chatId?: number }).chatId);
    if (!Number.isFinite(chatId) || chatId === 0 || Math.abs(chatId) === 777000) {
      await msg.edit({
        text: "❌ 无法识别当前对话，请在私聊中重新发送 `.switch go`。",
      });
      return;
    }
    clearProgressSnapshot(DEFAULT_SWITCH_HOME);
    clearRuntimeReadyMarker(DEFAULT_SWITCH_HOME);
    markSwitchInProgress({ source: current, target, reason: "plugin-go" });
    try {
      state.pendingNotification = {
        chatId,
        msgId: msg.id,
        target,
      };
      state.pendingLogin = null;
      state.stagedSecrets = {};
      saveSwitchState(state, DEFAULT_SWITCH_HOME);
      spawnController(current, target);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      clearSwitchInProgress();
      await msg.edit({
        text: [
          `❌ 无法启动切换`,
          ``,
          message,
          ``,
          `会在同级目录或原运行时目录下使用 telebox / telebox-next 子目录；`,
          `没有的那一版会自动创建并下载。`,
        ].join("\n"),
      });
      return;
    }
    void pollSwitchProgress(msg);
  }
})();

function readDeadLockPid(): { pid: number } | "missing" | null {
  try {
    const lockFile = path.join(DEFAULT_SWITCH_HOME, "in-progress.lock");
    if (!fs.existsSync(lockFile)) return "missing";
    const st = fs.statSync(lockFile);
    const ageMs = Date.now() - st.mtimeMs;
    const raw = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: unknown };
    const pid = typeof raw?.pid === "number" ? raw.pid : undefined;
    if (!pid || pid === process.pid) return null;
    try {
      process.kill(pid, 0);
      return null; // alive
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH" && ageMs > 30_000) {
        return { pid };
      }
      return null;
    }
  } catch {
    return null;
  }
}

async function pollSwitchProgress(msg: MessageContext): Promise<void> {
  const started = Date.now();
  const MAX_MS = 25 * 60 * 1000;
  const INTERVAL_MS = 1500;
  let lastText = "";
  let noSnapTicks = 0;
  let editFailures = 0;
  let ticks = 0;

  while (Date.now() - started < MAX_MS) {
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
    ticks += 1;
    const snap = readProgressSnapshot(DEFAULT_SWITCH_HOME);

    if (!snap) {
      noSnapTicks += 1;
      if (noSnapTicks > 40) {
        const dead = readDeadLockPid();
        if (dead === "missing" || dead !== null) {
          if (dead !== "missing") clearSwitchInProgress();
          try {
            await msg.edit({
              text: "❌ 切换失败：切换控制器未能写入进度或已提前退出。\n\n当前 bot 未被停止，可重新发 .switch go 重试。",
            });
          } catch { /* ignore edit error */ }
          break;
        }
      }
      continue;
    }
    noSnapTicks = 0;

    if (!snap.done && !snap.failed && ticks > 30) {
      const dead = readDeadLockPid();
      if (dead !== "missing" && dead !== null) {
        clearSwitchInProgress();
        try {
          await msg.edit({
            text: `❌ 切换失败：切换控制器进程（PID ${dead.pid}）已退出，进度中断。\n\n当前 bot 未被停止，可重新发 .switch go 重试。`,
          });
        } catch { /* ignore edit error */ }
        break;
      }
    }

    let edited = true;
    if (snap.text && snap.text !== lastText) {
      try {
        await msg.edit({ text: snap.text });
        lastText = snap.text;
        editFailures = 0;
      } catch (err) {
        edited = false;
        editFailures += 1;
        console.warn(`[switch] progress edit failed (${editFailures}/5):`, err);
        if (editFailures >= 5) break;
      }
    }
    // On failure keep retrying until the failed text actually landed (or 5 errors).
    if (snap.failed) {
      if (edited || editFailures >= 5) break;
    } else if (snap.done) {
      break;
    }
  }
}

export default plugin;
