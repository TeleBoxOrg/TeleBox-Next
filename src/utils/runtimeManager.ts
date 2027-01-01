import { TelegramClient } from "@mtcute/node";
import { createMtcuteClient, destroyMtcuteClient } from "./mtcuteClient";
import { initializeClientSession } from "./loginManager";
import { logger } from "./logger";
import {
  loadPluginsForRuntime,
  unloadPluginsForRuntime,
} from "./pluginManager";
import { resetCircuitBreaker } from "./channelGapBreaker";
import { loadSwitchState, saveSwitchState, DEFAULT_SWITCH_HOME } from "./versionSwitchState";
import {
  formatSwitchNotificationText,
  writeRuntimeReadyMarker,
} from "./versionSwitchProgress";

import {
  createGenerationContext,
  type DrainResult,
  type GenerationContext,
} from "./generationContext";
import { withTimeout } from "./asyncHelpers";
import { registerRuntimeAccess } from "./runtimeAccess";
import { runStartupHooks } from "./startupHooks";

export type { DrainResult, GenerationContext };

export type RuntimeState =
  | "starting"
  | "running"
  | "reloading"
  | "stopping"
  | "draining"
  | "failed";

export interface TeleBoxRuntime {
  generation: number;
  state: RuntimeState;
  client: TelegramClient;
  context: GenerationContext;
  signal: AbortSignal;
  createdAt: number;
  meId?: string;
  dispatcher?: import("@mtcute/dispatcher").Dispatcher;
}

const RUNTIME_DRAIN_TIMEOUT_MS = 60_000;
const CLIENT_DESTROY_TIMEOUT_MS = 30_000;

let currentRuntime: TeleBoxRuntime | null = null;
let transitionPromise: Promise<TeleBoxRuntime | void> | null = null;
let nextGeneration = 1;

function logDrainResult(runtime: TeleBoxRuntime, reason: string, result: DrainResult): void {
  console.log(
    `[RUNTIME] Gen${runtime.generation} ${reason}: completed=${result.completed} timedOut=${result.timedOut} pendingTasks=${result.pendingTasks} pendingDisposables=${result.pendingDisposables} errors=${result.errors.length}`
  );
}

async function createClient(): Promise<TelegramClient> {
  return await createMtcuteClient();
}

async function destroyClient(client: TelegramClient): Promise<void> {
  await withTimeout(
    destroyMtcuteClient(client),
    CLIENT_DESTROY_TIMEOUT_MS,
    "destroy client"
  );
}

async function buildRuntime(): Promise<TeleBoxRuntime> {
  const client = await createClient();
  const generation = nextGeneration++;
  const context = createGenerationContext(generation);
  const runtime: TeleBoxRuntime = {
    generation,
    state: "starting",
    client,
    context,
    signal: context.signal,
    createdAt: Date.now(),
  };

  const sessionInfo = await context.runTask(
    async () => await initializeClientSession(client, context),
    { label: "runtime:initialize-client-session" }
  );
  runtime.meId = sessionInfo.meId;

  // mtcute publishes connection states through onConnectionState. Rebuild the
  // full runtime only when it remains offline beyond the grace period.
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const DISCONNECT_RELOAD_DELAY_MS = 30_000;
  const onConnectionState = (state: string): void => {
    if (state === "offline") {
      if (disconnectTimer) return; // already scheduled
      logger.warn(
        `[RUNTIME] Client offline, scheduling reload in ${DISCONNECT_RELOAD_DELAY_MS / 1000}s...`
      );
      disconnectTimer = setTimeout(async () => {
        disconnectTimer = null;
        if (runtime.state !== "running") return;
        logger.warn("[RUNTIME] Offline grace period elapsed, triggering runtime reload...");
        try {
          await reloadRuntime();
        } catch (err: unknown) {
          logger.error("[RUNTIME] Auto-reload on disconnect failed:", err);
        }
      }, DISCONNECT_RELOAD_DELAY_MS);
    } else if (state === "connected") {
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
        logger.info("[RUNTIME] Client reconnected before reload, canceling scheduled reload.");
      }
    }
  };
  client.onConnectionState.add(onConnectionState);

  // Register cleanup so neither listener nor timer leaks across generations.
  context.trackDisposable(() => {
    client.onConnectionState.remove(onConnectionState);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  }, { label: "runtime:disconnect-watchdog-cleanup" });

  return runtime;
}

async function resolvePendingSwitchNotification(
  client: TelegramClient,
  currentVersion: "teleproto" | "mtcute"
): Promise<void> {
  try {
    const state = loadSwitchState(DEFAULT_SWITCH_HOME);
    const notification = state.pendingNotification;
    if (!notification || notification.target !== currentVersion) return;

    // Plain text — msg.edit often has no Markdown parseMode
    const text = formatSwitchNotificationText(notification, currentVersion);

    // Retry editMessage up to 3 times with backoff (handles transient floods / timing)
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await withTimeout(
          client.editMessage({
            chatId: notification.chatId,
            message: notification.msgId,
            text,
          }),
          10_000,
          "switch notification edit"
        );
        // Success
        state.pendingNotification = null;
        saveSwitchState(state, DEFAULT_SWITCH_HOME);
        console.log("[RUNTIME] Resolved pending switch notification");
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        console.warn(`[RUNTIME] resolvePendingSwitchNotification edit failed (attempt ${attempt}/3):`, lastErr.message);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }

    // All retries failed — log error but do NOT clear notification so it can be retried on next restart
    console.error("[RUNTIME] resolvePendingSwitchNotification failed after 3 attempts:", lastErr);
  } catch (err) {
    // Unexpected error in state loading — log but don't clear notification
    console.error("[RUNTIME] resolvePendingSwitchNotification unexpected error:", err instanceof Error ? err.message : err);
  }
}

async function startFreshRuntime(): Promise<TeleBoxRuntime> {
  // Reset channel gap circuit-breaker state for the new runtime
  await resetCircuitBreaker();
  const runtime = await buildRuntime();
  currentRuntime = runtime;
  try {
    await loadPluginsForRuntime(runtime);
    // 切换后上线后，编辑之前留下的"正在切换…"通知消息
    await resolvePendingSwitchNotification(runtime.client, "mtcute");
    // Startup hooks registered by plugins (GitHub update channel, pending status
    // deletes/reactions, resume autofix) run fire-and-forget with error isolation.
    await runStartupHooks();
    runtime.state = "running";
    try {
      writeRuntimeReadyMarker({ version: "mtcute" });
    } catch (err) {
      logger.warn("[RUNTIME] Failed to write runtime-ready marker:", err);
    }
    return runtime;
  } catch (error) {
    runtime.state = "failed";
    currentRuntime = null;
    runtime.context.abort("Runtime startup failed");
    await runtime.context.dispose(RUNTIME_DRAIN_TIMEOUT_MS).catch((disposeError) => {
      console.error("[RUNTIME] Failed to dispose runtime after startup error:", disposeError);
    });
    await destroyClient(runtime.client).catch((destroyError) => {
      console.error("[RUNTIME] Failed to destroy runtime after startup error:", destroyError);
    });
    throw error;
  }
}

async function drainRuntime(
  runtime: TeleBoxRuntime,
  reason: string,
  timeoutMs = RUNTIME_DRAIN_TIMEOUT_MS
): Promise<DrainResult> {
  runtime.state = "draining";
  console.log(`[RUNTIME] Gen${runtime.generation} draining: ${reason}`);
  runtime.context.abort(reason);
  const result = await runtime.context.dispose(timeoutMs);
  logDrainResult(runtime, reason, result);
  if (result.timedOut) {
    console.warn(
      `[RUNTIME] Gen${runtime.generation} drain timed out: ${result.pendingTasks} pending tasks, ${result.pendingDisposables} pending disposables.`
    );
  } else if (result.errors.length > 0) {
    console.warn(
      `[RUNTIME] Gen${runtime.generation} drained with ${result.errors.length} disposable error(s).`
    );
  } else {
    console.log(`[RUNTIME] Gen${runtime.generation} drain complete.`);
  }
  return result;
}

async function disposeRuntime(
  runtime: TeleBoxRuntime,
  reason: string
): Promise<DrainResult> {
  if (runtime.context.state === "disposed") {
    console.log(`[RUNTIME] Generation ${runtime.generation} already disposed before ${reason}.`);
    await destroyClient(runtime.client);
    return {
      completed: true,
      timedOut: false,
      errors: [],
      pendingTasks: 0,
      pendingDisposables: 0,
    };
  }

  const drainResult = await drainRuntime(runtime, reason);
  try {
    await destroyClient(runtime.client);
  } catch (error) {
    console.error(`[RUNTIME] Failed to destroy generation ${runtime.generation} client:`, error);
    throw error;
  }
  return drainResult;
}

export function getCurrentRuntime(): TeleBoxRuntime {
  if (!currentRuntime) {
    throw new Error("TeleBox-Next runtime is not initialized");
  }
  return currentRuntime;
}

export function tryGetCurrentRuntime(): TeleBoxRuntime | null {
  return currentRuntime;
}

export function getCurrentGeneration(): number {
  return currentRuntime?.generation ?? 0;
}

export function isRuntimeTransitioning(): boolean {
  return transitionPromise !== null;
}

export function getCurrentGenerationContext(): GenerationContext {
  return getCurrentRuntime().context;
}

export function tryGetCurrentGenerationContext(): GenerationContext | null {
  return currentRuntime?.context ?? null;
}

export async function getGlobalClient(): Promise<TelegramClient> {
  return getCurrentRuntime().client;
}

export async function startRuntime(): Promise<TeleBoxRuntime> {
  if (currentRuntime?.state === "running") {
    return currentRuntime;
  }
  if (transitionPromise) {
    const runtime = await transitionPromise;
    if (!runtime || !("client" in runtime)) {
      throw new Error("Runtime transition did not produce a running runtime");
    }
    return runtime;
  }

  transitionPromise = (async () => {
    return await startFreshRuntime();
  })();

  try {
    const runtime = await transitionPromise;
    if (!runtime || !("client" in runtime)) {
      throw new Error("Runtime startup failed");
    }
    return runtime;
  } finally {
    transitionPromise = null;
  }
}

export async function reloadRuntime(): Promise<TeleBoxRuntime> {
  if (transitionPromise) {
    const runtime = await transitionPromise;
    if (!runtime || !("client" in runtime)) {
      throw new Error("Runtime reload failed");
    }
    return runtime;
  }

  transitionPromise = (async () => {
    if (!currentRuntime) {
      return await startFreshRuntime();
    }

    const oldRuntime = currentRuntime;
    oldRuntime.state = "reloading";

    try {
      await unloadPluginsForRuntime(oldRuntime);
      await disposeRuntime(oldRuntime, "Runtime reload");
    } catch (error) {
      oldRuntime.state = "failed";
      throw error;
    }

    const newRuntime = await buildRuntime();
    currentRuntime = newRuntime;

    try {
      await loadPluginsForRuntime(newRuntime);
      newRuntime.state = "running";
      return newRuntime;
    } catch (error) {
      console.error("[RUNTIME] Failed to load plugins after reload, keeping runtime alive:", error);
      // Keep the new runtime alive: it has a working client, only plugins failed.
      // Setting currentRuntime = null previously made the bot completely dead
      // (getGlobalClient() throws, all commands fail, no message delivery).
      newRuntime.state = "failed";
      currentRuntime = newRuntime;
      throw error;
    }
  })();

  try {
    const runtime = await transitionPromise;
    if (!runtime || !("client" in runtime)) {
      throw new Error("Runtime reload failed");
    }
    return runtime;
  } finally {
    transitionPromise = null;
  }
}

export async function shutdownRuntime(): Promise<void> {
  if (transitionPromise) {
    await transitionPromise;
  }
  if (!currentRuntime) return;

  const runtime = currentRuntime;
  runtime.state = "stopping";
  currentRuntime = null;

  runtime.context.abort("Runtime shutdown");
  await unloadPluginsForRuntime(runtime);
  await disposeRuntime(runtime, "Runtime shutdown");
}

// Register late-bound accessors so pluginManager / channelGapBreaker /
// loginManager never need to import this module (breaks the cycle).
registerRuntimeAccess({
  getCurrentGeneration,
  tryGetCurrentRuntime,
  getGlobalClient,
  reloadRuntime,
  startRuntime,
});
