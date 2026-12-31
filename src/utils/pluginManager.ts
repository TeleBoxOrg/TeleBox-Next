import path from "path";
import fs from "fs";
import { isValidPlugin, Plugin } from "@utils/pluginBase";
import type { PanelSettingsAdapter } from "@utils/pluginBase";
import { Dispatcher, MessageContext } from "@mtcute/dispatcher";
import { getCachedAliasMap } from "./aliasDB";
import { parseCommandText } from "./commandParse";
import { getPrefixes, setPrefixes } from "./prefixes";
import { cronManager } from "./cronManager";
import { logger } from "./logger";
import { getErrorMessage } from "./errorHelpers";
import type { TeleBoxRuntime } from "./runtimeManager";
import {
  getCurrentGeneration,
  getGlobalClient,
  reloadRuntime,
  tryGetCurrentRuntime,
} from "./runtimeAccess";

type PluginEntry = {
  original?: string;
  aliasFinal?: string;
  plugin: Plugin;
};

const validPlugins: Plugin[] = [];
const plugins: Map<string, PluginEntry> = new Map();
const loadedPluginFiles: Set<string> = new Set();
let pluginLoadDepth = 0;

const USER_PLUGIN_PATH = path.join(process.cwd(), "plugins");
const DEFAUTL_PLUGIN_PATH = path.join(process.cwd(), "src", "plugin");
const PROJECT_ROOT = process.cwd();
const CACHE_PURGE_EXCLUDE = new Set<string>([
  path.resolve(PROJECT_ROOT, "src/utils/pluginManager.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/pluginManager.js"),
  path.resolve(PROJECT_ROOT, "src/utils/pluginBase.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/pluginBase.js"),
  // prefixes.ts owns prefix state; purging resets state and re-logs banner.
  path.resolve(PROJECT_ROOT, "src/utils/prefixes.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/prefixes.js"),
  path.resolve(PROJECT_ROOT, "src/utils/cronManager.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/cronManager.js"),
  path.resolve(PROJECT_ROOT, "src/utils/runtimeManager.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/runtimeManager.js"),
  path.resolve(PROJECT_ROOT, "src/utils/runtimeAccess.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/runtimeAccess.js"),
  // Logger overrides console.* once at startup. Purging it on reload caused
  // the new Logger class to capture the already-wrapped console.log as
  // "original", stacking another wrapper every reload (visible as nested
  // timestamps in PM2 logs).
  path.resolve(PROJECT_ROOT, "src/utils/logger.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/logger.js"),
  // channelGapBreaker holds the per-channel failure window + cooldown map.
  // Purging it on reload reset the 6h cooldown state, allowing the breaker
  // to re-fire repeatedly for the same channel within minutes. Also avoids
  // a split-brain where runtimeManager (excluded) and logger (was purged)
  // referenced different module instances.
  path.resolve(PROJECT_ROOT, "src/utils/channelGapBreaker.ts"),
  path.resolve(PROJECT_ROOT, "src/utils/channelGapBreaker.js"),
  // Shared CJS helpers used by precompiled plugins. Purging this on reload
  // is harmless (stateless) but wasteful — every plugin re-require()s it.
  path.resolve(PROJECT_ROOT, "scripts/cjs-helpers.js"),
]);

function normalizePath(filePath: string): string {
  return path.resolve(filePath);
}

function isProjectFile(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return normalized.startsWith(PROJECT_ROOT + path.sep);
}

function shouldPurgeCache(filePath: string): boolean {
  if (!filePath) return false;
  const normalized = normalizePath(filePath);
  if (!isProjectFile(normalized)) return false;
  if (CACHE_PURGE_EXCLUDE.has(normalized)) return false;
  if (normalized.includes(`${path.sep}node_modules${path.sep}`)) return false;
  // Only purge plugin subtrees — shared src/utils/** modules hold singletons
  // (caches, registries, stateful helpers) that must survive hot reloads.
  if (
    !normalized.startsWith(USER_PLUGIN_PATH + path.sep) &&
    !normalized.startsWith(DEFAUTL_PLUGIN_PATH + path.sep)
  ) {
    return false;
  }
  if (!/\.(ts|js|cjs|mjs|cts|mts)$/.test(normalized)) return false;
  return true;
}

function collectModuleSubtree(moduleId: string, visited = new Set<string>()): Set<string> {
  const resolved = require.resolve(moduleId);
  const mod = require.cache[resolved];
  if (!mod) return visited;
  if (visited.has(mod.id)) return visited;
  visited.add(mod.id);

  for (const child of mod.children || []) {
    if (child?.id && shouldPurgeCache(child.id)) {
      collectModuleSubtree(child.id, visited);
    }
  }

  return visited;
}

function purgeModuleCache(modulePaths: Iterable<string>): void {
  const idsToDelete = new Set<string>();

  for (const filePath of modulePaths) {
    try {
      const resolved = require.resolve(filePath);
      if (!shouldPurgeCache(resolved)) continue;
      idsToDelete.add(resolved);
      const subtree = collectModuleSubtree(resolved);
      for (const id of subtree) {
        if (shouldPurgeCache(id)) {
          idsToDelete.add(id);
        }
      }
    } catch (e: unknown) {
      // File may already be deleted so require.resolve throws — still drop
      // its normalized path from require.cache. Never throw from purge.
      try {
        const normalized = normalizePath(filePath);
        if (shouldPurgeCache(normalized)) {
          idsToDelete.add(normalized);
        }
      } catch {
        // ignore fallback failure
      }
    }
  }

  for (const id of idsToDelete) {
    delete require.cache[id];
  }

  if (idsToDelete.size > 0) {
    logger.info(`[RELOAD] Purged ${idsToDelete.size} module cache entries.`);
  }
}

function dynamicRequireWithDeps(filePath: string) {
  try {
    const normalized = normalizePath(filePath);
    loadedPluginFiles.add(normalized);
    delete require.cache[require.resolve(normalized)];
    return require(normalized);
  } catch (err: unknown) {
    // Downgrade to debug for known missing-module errors (e.g. teleproto-dependent
    // plugins that haven't been migrated yet). Unexpected errors still log as errors.
    const isMissingModule = err instanceof Error
      && err.message?.startsWith("Cannot find module");
    if (isMissingModule) {
      logger.debug(`Skipped plugin ${filePath}: ${err.message}`);
    } else {
      logger.error(`Failed to require ${filePath}:`, err);
    }
    return null;
  }
}

async function setPlugins(basePath: string) {
  const files = fs
    .readdirSync(basePath)
    .filter((file) => file.endsWith(".ts"));

  // Pre-index aliases by the token before the first literal space. An entry
  // (alias, final) satisfies `final === cmd || final.startsWith(cmd + " ")`
  // iff that token equals cmd — avoids filtering all aliases per command.
  const aliasEntries = Array.from(getCachedAliasMap().entries());
  const aliasesByCmd = new Map<string, Array<[string, string]>>();
  for (const [original, final] of aliasEntries) {
    const spaceIdx = final.indexOf(" ");
    const firstToken = spaceIdx === -1 ? final : final.slice(0, spaceIdx);
    let bucket = aliasesByCmd.get(firstToken);
    if (!bucket) {
      bucket = [];
      aliasesByCmd.set(firstToken, bucket);
    }
    bucket.push([original, final]);
  }

  for (const file of files) {
    // Synchronous body: no `await` inside the loop, so each directory loads in
    // one uninterrupted pass with no interleaving microtask gaps.
    const pluginPath = path.resolve(basePath, file);
    const mod = dynamicRequireWithDeps(pluginPath);
    if (!mod) continue;
    const plugin = mod.default;

    if (isValidPlugin(plugin)) {
      if (!plugin.name) {
        plugin.name = path.basename(file, ".ts");
      }

      validPlugins.push(plugin);
      const cmds = Object.keys(plugin.cmdHandlers);

      for (const cmd of cmds) {
        plugins.set(cmd, { plugin });

        // Space-free cmd matches its whole first-token bucket exactly;
        // multi-word cmd keys fall back to scanning aliasEntries.
        const relatedAliases = cmd.includes(" ")
          ? aliasEntries.filter(([, final]) => final === cmd || final.startsWith(cmd + " "))
          : aliasesByCmd.get(cmd) || [];

        for (const [original, final] of relatedAliases) {
          plugins.set(original, {
            plugin,
            original: cmd,
            aliasFinal: final,
          });
        }
      }
    }
  }
}

function isPluginLoadInProgress(): boolean {
  return pluginLoadDepth > 0;
}

function getPluginEntry(command: string): PluginEntry | undefined {
  return plugins.get(command);
}

function listCommands(): string[] {
  return Array.from(plugins.keys()).sort((a, b) => a.localeCompare(b));
}

const getCachedAlias = () => getCachedAliasMap();

function getCommandFromMessage(
  msg: MessageContext | string,
  diyPrefixes?: string[]
): string | null {
  const text = typeof msg === "string" ? msg : msg.text;
  if (!text) return null;

  const pfs = diyPrefixes && diyPrefixes.length > 0 ? diyPrefixes : getPrefixes();
  return parseCommandText(text, pfs, getCachedAlias);
}

function isMessageNotModifiedError(error: unknown): boolean {
  if (!error) return false;
  const err = error as {
    errorMessage?: unknown;
    message?: unknown;
    name?: unknown;
  };
  if (err.errorMessage === "MESSAGE_NOT_MODIFIED") return true;
  if (err.name === "MessageNotModifiedError") return true;
  const text = `${typeof err.message === "string" ? err.message : ""} ${
    typeof err.errorMessage === "string" ? err.errorMessage : ""
  } ${getErrorMessage(error)}`;
  return /MESSAGE_NOT_MODIFIED|message (?:is )?not modified|message data is identical/i.test(text);
}

async function dealCommandPluginWithMessage(param: {
  cmd: string;
  isEdited?: boolean;
  msg: MessageContext;
  trigger?: MessageContext;
}) {
  const { cmd, msg, isEdited, trigger } = param;
  const pluginEntry = getPluginEntry(cmd);

  try {
    if (!pluginEntry) return;

    if (isEdited && pluginEntry.plugin.ignoreEdited) {
      return;
    }

    const original = pluginEntry.original;
    let targetCmd = original || cmd;
    let targetMsg: MessageContext = msg;

    if (original && pluginEntry.aliasFinal && pluginEntry.aliasFinal !== original) {
      const pfs = getPrefixes();
      const text: string = msg.text || "";
      const matched = pfs.find((p) => text.startsWith(p)) || "";
      const rest = text.slice(matched.length).trim();
      const parts = rest.split(/\s+/).filter(Boolean);

      const aliasParts = cmd.split(/\s+/).filter(Boolean);
      const finalParts = pluginEntry.aliasFinal.split(/\s+/).filter(Boolean);

      if (
        parts.length >= aliasParts.length &&
        aliasParts.every((w, idx) => parts[idx] === w)
      ) {
        const extraParts = parts.slice(aliasParts.length);
        const newRest = [...finalParts, ...extraParts].join(" ");
        const newText = matched + newRest;

        // mtcute Message.text is a class getter backed by raw.message, so we
        // cannot Object.assign/defineProperty a fake message like gramjs did.
        // Wrap the real MessageContext in a Proxy that overrides `text` while
        // delegating every other property (and binding methods to the real
        // context so `this` stays intact).
        targetMsg = new Proxy(msg, {
          get(target, prop, receiver) {
            if (prop === "text") return newText;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as MessageContext;
      }
    }

    const handler = pluginEntry.plugin.cmdHandlers[targetCmd];
    if (handler) {
      await handler(targetMsg, trigger);
    }
  } catch (error: unknown) {
    // A no-op edit is not a command failure: message edit APIs report
    // MessageNotModifiedError when a handler leaves the text as-is. Logging it
    // and trying to overwrite the message with an error string is pure noise.
    if (isMessageNotModifiedError(error)) return;
    logger.error("Command handler error:", error);
    const errorMsg = `处理命令时出错：${getErrorMessage(error)}`;
    try {
      await msg.edit({ text: errorMsg });
    } catch (editError: unknown) {
      if (isMessageNotModifiedError(editError)) return;
      logger.error("Failed to show command error message (client may be destroyed):", editError);
    }
  }
}

async function dealCommandPlugin(
  msg: MessageContext,
  isEdited: boolean
): Promise<void> {
  // gramjs exposed `msg.savedPeerId` to flag Saved Messages; mtcute has no such
  // property, so that check was always undefined and effectively dead. In
  // mtcute, a message is in Saved Messages when its chat id equals our own user
  // id. Compare against the self id cached on the runtime at login (avoids an
  // extra getMe() round-trip per message).
  const meId = tryGetCurrentRuntime()?.meId;
  const isSavedMessage = meId != null && String(msg.chat.id) === meId;
  // gramjs `msg.out` → mtcute `msg.isOutgoing`. Only react to our own outgoing
  // commands (or saved-messages), matching the userbot model.
  if (msg.isOutgoing || isSavedMessage) {
    const cmd = getCommandFromMessage(msg);
    if (cmd) {
      await dealCommandPluginWithMessage({ cmd, msg, isEdited });
    }
  }
}

async function dealNewMsgEvent(msg: MessageContext): Promise<void> {
  await dealCommandPlugin(msg, false);
}

async function dealEditedMsgEvent(msg: MessageContext): Promise<void> {
  await dealCommandPlugin(msg, true);
}

const listenerHandleEdited =
  process.env.TB_LISTENER_HANDLE_EDITED?.split(/\s+/g).filter(
    (p) => p.length > 0
  ) || [];

logger.info(
  `[LISTENER_HANDLE_EDITED] 不忽略监听编辑的消息的插件: ${
    listenerHandleEdited.length === 0
      ? "未设置"
      : listenerHandleEdited.join(", ")
  } (可使用环境变量 TB_LISTENER_HANDLE_EDITED 设置, 多个插件用空格分隔)`
);

async function runPluginSetup(plugin: Plugin, runtime: TeleBoxRuntime): Promise<void> {
  if (typeof plugin.setup !== "function") return;
  await runtime.context.runTask(
    async () => {
      await plugin.setup?.({
        generation: runtime.generation,
        signal: runtime.signal,
        lifecycle: runtime.context,
      });
    },
    { label: `plugin-setup:${plugin.name || "unknown"}` }
  );
}

// mtcute's Dispatcher runs, within a single handler group, ONLY the first
// matching handler and then stops propagation unless that handler returns
// PropagationAction.Continue. The root command router (registered in group 0
// before this function runs) matches every message and returns void, which
// would shadow every plugin listen/event handler that also landed in group 0 —
// they would silently never fire. Give each plugin's listen/event handlers
// their own dedicated, monotonically increasing handler group: mtcute iterates
// all groups in order, so every plugin group runs independently of the root
// router and of each other. Group 0 stays reserved for the root command router.
let pluginHandlerGroupSeq = 0;
function nextPluginHandlerGroup(): number {
  return ++pluginHandlerGroupSeq;
}

function dealListenMessagePlugin(runtime: TeleBoxRuntime, dispatcher: Dispatcher): void {
  // Each runtime generation rebuilds the dispatcher from scratch, so reset the
  // group counter to keep group numbers stable and bounded across reloads.
  pluginHandlerGroupSeq = 0;

  for (const plugin of validPlugins) {
    const messageHandler = plugin.listenMessageHandler;
    if (messageHandler) {
      const group = nextPluginHandlerGroup();
      dispatcher.onNewMessage(async (msg: MessageContext) => {
        if (runtime.generation !== getCurrentGeneration()) return;
        try {
          await messageHandler(msg);
        } catch (error: unknown) {
          logger.error("listenMessageHandler NewMessage error:", error);
        }
      }, group);

      if (
        !plugin.listenMessageHandlerIgnoreEdited ||
        (plugin.name && listenerHandleEdited.includes(plugin.name))
      ) {
        dispatcher.onEditMessage(async (msg: MessageContext) => {
          if (runtime.generation !== getCurrentGeneration()) return;
          try {
            await messageHandler(msg, { isEdited: true });
          } catch (error: unknown) {
            logger.error("listenMessageHandler EditedMessage error:", error);
          }
        }, group);
      }
    }

    // Raw event handlers: pluginBase exposes them as { kind, handler } where
    // handler receives the update context (typed unknown in the contract).
    // pluginManager narrows per kind here and wires them to the dispatcher.
    const eventHandlers = plugin.eventHandlers;
    if (Array.isArray(eventHandlers) && eventHandlers.length > 0) {
      for (const eh of eventHandlers) {
        const group = nextPluginHandlerGroup();
        const safeHandler = async (ctx: unknown) => {
          if (runtime.generation !== getCurrentGeneration()) return;
          try {
            await eh.handler(ctx);
          } catch (error: unknown) {
            logger.error("eventHandler error:", error);
          }
        };
        switch (eh.kind) {
          case "editMessage":
            dispatcher.onEditMessage((msg: MessageContext) => safeHandler(msg), group);
            break;
          case "rawUpdate":
            dispatcher.onRawUpdate((upd: unknown) => safeHandler(upd), group);
            break;
          case "newMessage":
          default:
            dispatcher.onNewMessage((msg: MessageContext) => safeHandler(msg), group);
            break;
        }
      }
    }
  }
}

function dealCronPlugin(runtime: TeleBoxRuntime): void {
  for (const plugin of validPlugins) {
    const cronTasks = plugin.cronTasks;
    if (cronTasks) {
      const keys = Object.keys(cronTasks);
      for (const key of keys) {
        const cronTask = cronTasks[key];
        cronManager.set(key, cronTask.cron, async () => {
          if (runtime.signal.aborted || runtime.generation !== getCurrentGeneration()) return;
          const client = await getGlobalClient();
          await cronTask.handler(client as never);
        }, runtime.context);
      }
    }
  }
}

async function runPluginCleanup(plugin: Plugin, runtime: TeleBoxRuntime): Promise<void> {
  if (typeof plugin.cleanup !== "function") return;
  // Do NOT wrap cleanup in runTask — by the time cleanup runs, the runtime
  // context has already been aborted, so runTask would reject immediately
  // with "Unload generation N" / "Runtime reload", preventing all plugin
  // cleanup from executing and crashing the reload flow.
  try {
    await plugin.cleanup?.();
  } catch (error: unknown) {
    logger.error(`[RELOAD] Plugin cleanup failed: ${plugin.name || "unknown"}`, error);
  }
}

async function unloadPluginsForRuntime(runtime: TeleBoxRuntime) {
  const oldPlugins = [...validPlugins];
  const oldPluginFiles = [...loadedPluginFiles];

  if (!runtime.signal.aborted) {
    runtime.context.abort(`Unload generation ${runtime.generation}`);
  }

  // 并行清理所有旧插件
  await Promise.all(oldPlugins.map((plugin) => runPluginCleanup(plugin, runtime)));

  logger.info(
    `[RELOAD] Gen${runtime.generation} unloading plugins`
  );

  validPlugins.length = 0;
  plugins.clear();
  loadedPluginFiles.clear();
  purgeModuleCache(oldPluginFiles);
}

async function loadPluginsForRuntime(runtime: TeleBoxRuntime) {
  pluginLoadDepth++;
  try {
    await setPlugins(USER_PLUGIN_PATH);
    await setPlugins(DEFAUTL_PLUGIN_PATH);
  } finally {
    pluginLoadDepth--;
  }

  // Isolate setup failures: a single plugin setup() throwing must NOT prevent
  // subsequent plugins from being initialized. Otherwise plugins later in the
  // load order keep their cmdHandlers registered (setPlugins already populated
  // the `plugins` map) but never receive their lifecycle, so invoking them
  // raises "lifecycle is not initialized" until the next reload.
  await Promise.all(validPlugins.map(async (plugin) => {
    try {
      await runPluginSetup(plugin, runtime);
    } catch (error: unknown) {
      logger.error(
        `[RELOAD] Plugin setup failed: ${plugin.name || "unknown"} (continuing with remaining plugins)`,
        error
      );
    }
  }));

  const { client } = runtime;

  // One Dispatcher per runtime generation. mtcute's Dispatcher.for(client)
  // binds onUpdate/onRawUpdate on the shared client; destroy() alone does NOT
  // unbind them, so explicitly unbind() before destroy() on teardown.
  const dispatcher = Dispatcher.for(client);
  runtime.dispatcher = dispatcher;
  runtime.context.trackDisposable(
    async () => {
      try {
        dispatcher.unbind();
      } catch (error: unknown) {
        logger.error("[pluginManager] dispatcher.unbind() failed:", error);
      }
      await dispatcher.destroy();
    },
    { label: `dispatcher:gen-${runtime.generation}` }
  );

  // Root command router: outgoing messages → command dispatch.
  dispatcher.onNewMessage(async (msg: MessageContext) => {
    if (runtime.generation !== getCurrentGeneration()) return;
    await dealNewMsgEvent(msg);
  });
  dispatcher.onEditMessage(async (msg: MessageContext) => {
    if (runtime.generation !== getCurrentGeneration()) return;
    await dealEditedMsgEvent(msg);
  });

  dealListenMessagePlugin(runtime, dispatcher);
  dealCronPlugin(runtime);
  logger.info("[RELOAD] Dispatcher + plugin handlers registered after reload.");
}

async function loadPlugins(): Promise<boolean> {
    if (isPluginLoadInProgress()) {
    logger.warn(
      "[RELOAD] Skip nested plugin reload while plugins are still being required. Move loadPlugins() out of module top-level initialization."
    );
    return false;
  }

  try {
    // Delegate to reloadRuntime() which handles:
    //   1. Abort the old generation context
    //   2. Unload old plugins & drain disposables
    //   3. Create a NEW generation/context/client
    //   4. Load plugins on the fresh runtime
    //
    // The old approach (unloadPluginsForRuntime + loadPluginsForRuntime on
    // the same aborted runtime) caused all runTask/trackDisposable calls in
    // the new load phase to immediately reject because the context was
    // already aborted, breaking plugin setup, event handlers, and cron tasks.
    await reloadRuntime();
    return true;
  } catch (error: unknown) {
    logger.error("[RELOAD] loadPlugins via reloadRuntime failed:", error);
    return false;
  }
}

function getPluginPanelAdapters(): PanelSettingsAdapter[] {
  const adapters: PanelSettingsAdapter[] = [];
  for (const plugin of validPlugins) {
    if (plugin.panelAdapter) {
      adapters.push(plugin.panelAdapter);
    }
  }
  return adapters;
}

export {
  getPrefixes,
  setPrefixes,
  shouldPurgeCache,
  loadPlugins,
  loadPluginsForRuntime,
  unloadPluginsForRuntime,
  listCommands,
  getPluginEntry,
  dealCommandPluginWithMessage,
  getCommandFromMessage,
  getPluginPanelAdapters,
};
