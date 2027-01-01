#!/usr/bin/env node
/**
 * Standalone version-switch controller.
 *
 * Orchestrates a TeleBox version switch (teleproto ↔ mtcute). It is spawned
 * as a detached double-fork child process by the switch plugin so that the
 * switch survives a PM2 stop of the source bot.
 *
 * Flow (all steps inside ONE rollback try/catch):
 *   1. Prepare target edition (clone/npm only if no checkout exists) + config seed.
 *   2. Stop stale target PM2, offline session convert (before source stop).
 *   3. Match/install plugins + migrate configs (TPM-managed skip when index absent).
 *   4. Write full final summary into pendingNotification + inject session,
 *      stop source PM2. NEVER moves/deletes repo directories.
 *   5. Clear ready marker, start target PM2 with SWITCH_RUN_ID.
 *   6. Wait up to 180s for fresh runtime-ready marker AND PM2 online.
 *   Any failure → failed progress, journal rollback, restore target config,
 *   restart source (if stopped), failure pendingNotification, clean exit.
 */

import {
  loadSwitchState,
  saveSwitchState,
  DEFAULT_SWITCH_HOME,
  resolveExternalSessionPath,
  type SwitchNotification,
} from "./versionSwitchState";
import {
  matchPlugins,
  type PluginIndexEntry,
  type TeleBoxVersion,
  type MatchedPlugin,
} from "./versionSwitchCore";
import {
  installMatchedPlugins,
  restoreInstalledPlugins,
  executePluginDataMigration,
  restorePluginDataMigration,
  archiveUnmatchedPlugins,
  type InstalledPluginJournal,
  type PluginDataJournal,
} from "./versionSwitchFs";
import { spawnSync } from "child_process";
import {
  resolveRepoRoot,
  resolvePluginIndexPath,
  spawnTsxSync,
  ensureNestedLayout,
  pm2StartEdition,
  prepareEdition,
  PEER_DIR_NAME,
  isRunnableRepo,
} from "./versionSwitchPaths";
import { isValidRepo } from "./versionSwitch/paths";
import {
  SwitchProgressReporter,
  markSwitchInProgress,
  clearSwitchInProgress,
  clearRuntimeReadyMarker,
  readRuntimeReadyMarker,
  readProgressSnapshot,
} from "./versionSwitchProgress";
import type { RuntimeReadyMarker } from "./versionSwitchProgress";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const PM2_NAMES: Record<TeleBoxVersion, string> = {
  teleproto: "telebox",
  mtcute: "telebox-next",
};

const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 2_000;

/** Initialized inside main() only — zero git/clone/PM2 work at module load. */
let REPO_ROOTS: Record<TeleBoxVersion, string> | null = null;

// ─── Pure exported helpers (safe to unit-test without PM2/MTProto) ──────────

export function resolvePluginPlan(opts: {
  sourceIndex: Record<string, PluginIndexEntry> | null;
  targetIndex: Record<string, PluginIndexEntry> | null;
  targetIdxPath?: string | null;
  targetIndexPath?: string | null;
  sourceInstalled?: string[];
  targetAvailable?: string[];
}): { install: MatchedPlugin[]; unavailable: string[] } {
  if (!opts.sourceIndex || !opts.targetIndex) {
    return { install: [], unavailable: [] };
  }
  // Planning is pure: never touches filesystem or calls .replace on index paths.
  const matched = matchPlugins(
    opts.sourceInstalled ?? [],
    opts.sourceIndex,
    opts.targetIndex,
    opts.targetAvailable ?? [],
  );
  return {
    install: matched.install.filter((m) => !SYSTEM_PROVIDED_PLUGINS.has(m.name)),
    unavailable: matched.unavailable.filter((n) => !SYSTEM_PROVIDED_PLUGINS.has(n)),
  };
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function isTargetReady(
  marker: RuntimeReadyMarker | null | undefined,
  opts: {
    version: TeleBoxVersion;
    runId: string;
    notBeforeMs: number;
    pm2Online?: boolean;
    isPidAlive?: (pid: number) => boolean;
  },
): boolean {
  if (!marker) return false;
  if (opts.pm2Online === false) return false;
  if (marker.version !== opts.version) return false;
  if (!marker.runId || marker.runId !== opts.runId) return false;
  if (typeof marker.writtenAt !== "number" || marker.writtenAt < opts.notBeforeMs) return false;
  if (typeof marker.pid !== "number" || marker.pid <= 0) return false;
  const alive = opts.isPidAlive ?? defaultIsPidAlive;
  return alive(marker.pid);
}

/**
 * Pure rollback decision: restart source if stop was attempted/completed or
 * source PM2 is not currently online; leave a confirmed-online source alone
 * when stop was never attempted.
 */
export function shouldRestartSource(opts: {
  sourceStopped: boolean;
  sourceStopAttempted: boolean;
  sourcePm2Online: boolean;
}): boolean {
  return opts.sourceStopped || opts.sourceStopAttempted || !opts.sourcePm2Online;
}

export function buildFinalSwitchSummary(opts: {
  source: TeleBoxVersion;
  target: TeleBoxVersion;
  unavailable: string[];
  archivedCount: number;
  archiveRoot: string;
  sourceRoot: string;
  targetRoot: string;
  syncedCount: number;
}): string {
  const sourceLabel = opts.source === "teleproto" ? "TeleBox" : "TeleBox-Next";
  const targetLabel = opts.target === "teleproto" ? "TeleBox" : "TeleBox-Next";
  const maxList = 40;
  let unmatchedBlock: string;
  if (opts.unavailable.length === 0) {
    unmatchedBlock = "无（全部已匹配迁移）";
  } else {
    const shown = opts.unavailable.slice(0, maxList);
    const more =
      opts.unavailable.length > maxList
        ? `\n…另有 ${opts.unavailable.length - maxList} 个`
        : "";
    unmatchedBlock = shown.map((n) => `• ${n}`).join("\n") + more;
  }
  return [
    "—— 切换结果 ——",
    "",
    "1) 未迁移成功的插件（目标版无对应项，已归档）：",
    unmatchedBlock,
    opts.archivedCount > 0 ? `归档目录：${opts.archiveRoot}` : "",
    "",
    `2) 原版本（${sourceLabel}）目录：`,
    opts.sourceRoot,
    "",
    `3) 现在运行（${targetLabel}）目录：`,
    opts.targetRoot,
    "",
    `插件已同步：${opts.syncedCount} 个`,
  ].filter((line) => line !== "").join("\n");
}

// ─── PM2 helpers (no shell strings, bounded timeouts) ──────────────────────

function pm2FallbackBin(): string | null {
  const sibling = path.join(path.dirname(process.execPath), "pm2");
  return fs.existsSync(sibling) ? sibling : null;
}

function runPm2Raw(
  args: string[],
  timeoutMs: number,
): { status: number | null; output: string; errorCode?: string } {
  const opts = {
    encoding: "utf8" as const,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  };
  let res = spawnSync("pm2", args, opts);
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === "ENOENT") {
    const fallback = pm2FallbackBin();
    if (fallback) res = spawnSync(fallback, args, opts);
  }
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  return {
    status: res.status,
    output: `${stdout}${stderr}`,
    errorCode: (res.error as NodeJS.ErrnoException | undefined)?.code,
  };
}

function getPm2Process(
  name: string,
): { name: string; pid: number; pm2_env?: { status: string } } | undefined {
  try {
    const out = runPm2Raw(["jlist"], 10_000);
    if (out.status !== 0 || !out.output.trim()) return undefined;
    const start = out.output.indexOf("[");
    if (start < 0) return undefined;
    const list = JSON.parse(out.output.slice(start)) as Array<{
      name: string;
      pid: number;
      pm2_env?: { status: string };
    }>;
    return Array.isArray(list) ? list.find((p) => p.name === name) : undefined;
  } catch {
    return undefined;
  }
}

function runPm2(args: string[], label: string, allowMissing = false): void {
  const result = runPm2Raw(args, 30_000);
  if (result.status !== 0) {
    if (
      allowMissing &&
      /not found|doesn't exist|process or namespace not found/i.test(result.output)
    ) {
      console.log(`[controller] pm2 ${label}: process missing, treated as OK`);
      return;
    }
    throw new Error(
      `pm2 ${label} failed (status=${result.status}, err=${result.errorCode ?? "none"}): ${result.output.slice(-1500)}`,
    );
  }
  console.log(`[controller] pm2 ${label} OK`);
}

function pm2Stop(name: string): void {
  const proc = getPm2Process(name);
  if (!proc) {
    console.log(`[controller] pm2 stop ${name}: process missing, treated as OK`);
    return;
  }
  if (proc.pm2_env?.status === "stopped") {
    console.log(`[controller] pm2 stop ${name}: already stopped, treated as OK`);
    return;
  }
  runPm2(["stop", name], `stop ${name}`, true);
}

function isPm2Online(name: string): boolean {
  const proc = getPm2Process(name);
  return proc?.pm2_env?.status === "online" && proc.pid > 0;
}

function loadPluginIndex(
  indexPath: string | null,
): Record<string, PluginIndexEntry> | null {
  if (!indexPath) return null;
  try {
    if (!fs.existsSync(indexPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, PluginIndexEntry>;
    }
    return null;
  } catch (err) {
    console.warn(
      `[controller] failed to read plugin index ${indexPath}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

// ─── Controller-internal fs/config helpers ─────────────────────────────────

function roots(): Record<TeleBoxVersion, string> {
  if (!REPO_ROOTS) throw new Error("REPO_ROOTS not initialized");
  return REPO_ROOTS;
}

function listInstalledPlugins(version: TeleBoxVersion): string[] {
  const dir = path.join(roots()[version], "plugins");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
}

function listTargetNativePluginNames(pluginRepo: string): string[] {
  if (!pluginRepo || !fs.existsSync(pluginRepo)) return [];
  const names: string[] = [];
  for (const entry of fs.readdirSync(pluginRepo, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "outdated" || entry.name === "scripts" || entry.name.startsWith(".")) continue;
    const dir = path.join(pluginRepo, entry.name);
    const impl = path.join(dir, `${entry.name}.ts`);
    if (fs.existsSync(impl)) {
      names.push(entry.name);
      continue;
    }
    try {
      const hasTs = fs.readdirSync(dir).some((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
      if (hasTs) names.push(entry.name);
    } catch { /* ignore */ }
  }
  return names;
}

/** Built into src/plugin — never install from plugin repo or migrate user copy. */
const SYSTEM_PROVIDED_PLUGINS = new Set(["kitt"]);

function dropUserSpaceSystemPlugins(repoRoot: string): void {
  for (const name of SYSTEM_PROVIDED_PLUGINS) {
    const userFile = path.join(repoRoot, "plugins", `${name}.ts`);
    if (fs.existsSync(userFile)) {
      fs.rmSync(userFile, { force: true });
      console.log(`[controller] removed user-space ${name}.ts (now a system plugin)`);
    }
  }
}

const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;
const SESSION_NOISE_PATTERNS = [
  /CommonJS bundles are deprecated/i,
  /Learn more about switching to ESM/i,
  /ExperimentalWarning/i,
  /\(node:\d+\) Warning:/i,
  /\(node:\d+\) ExperimentalWarning/i,
];

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value == null) return "";
  return String(value);
}

function isSessionNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return SESSION_NOISE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function filterSessionLogLines(raw: unknown): string[] {
  const text = stripAnsi(toText(raw));
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => !isSessionNoiseLine(line) && !/^\s*at\s+/.test(line));
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateTrait(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function compactPathTokens(text: string): string {
  return text
    .replace(/'[^']{40,}'/g, (m) => {
      const inner = m.slice(1, -1);
      return `'…/${inner.split("/").pop()}'`;
    })
    .replace(/\/(?:[\w.@+-]+\/){3,}[\w.@+-]+/g, (m) => `…/${m.split("/").pop()}`);
}

function buildShortCause(fullCause: string, max = 160): string {
  const abiMatch = /NODE_MODULE_VERSION\s+(\d+)[\s\S]{0,160}?NODE_MODULE_VERSION\s+(\d+)/i.exec(
    fullCause,
  );
  if (abiMatch) {
    const pkg = /better_sqlite3\.node|better-sqlite3/i.test(fullCause)
      ? "better-sqlite3"
      : "原生模块";
    return truncateTrait(
      `${pkg} ABI 不匹配: 模块 NODE_MODULE_VERSION ${abiMatch[1]}, 当前 Node requires NODE_MODULE_VERSION ${abiMatch[2]}`,
      max,
    );
  }
  const compact = compactPathTokens(fullCause);
  if (compact.length <= max) return compact;
  const kw = /NODE_MODULE_VERSION|better_sqlite3|better-sqlite3|Error:|ENOENT|ABI/i.exec(compact);
  if (kw && kw.index > 20) {
    let start = kw.index - 60;
    if (start > 0) {
      const space = compact.lastIndexOf(" ", start);
      if (space > 0) start = space + 1;
    } else {
      start = 0;
    }
    return truncateTrait(compact.slice(start), max);
  }
  return truncateTrait(compact, max);
}

export function formatSessionConvertError(
  source: string,
  target: string,
  result: {
    status: number | null;
    signal: NodeJS.Signals | string | null;
    error?: Error;
    stdout?: unknown;
    stderr?: unknown;
  },
): string {
  const stderrLines = filterSessionLogLines(result.stderr);
  const stdoutLines = filterSessionLogLines(result.stdout);

  let fullCause = "";
  const fatalIdx = stderrLines.findIndex((line) =>
    line.includes("[session-convert] Fatal:"),
  );
  if (fatalIdx >= 0) {
    const fatalLines = stderrLines
      .slice(fatalIdx)
      .map((line, idx) =>
        idx === 0
          ? line.slice(line.indexOf("[session-convert] Fatal:") + "[session-convert] Fatal:".length)
          : line,
      );
    fullCause = collapseWhitespace(fatalLines.join(" "));
  } else if (result.error?.message) {
    fullCause = collapseWhitespace(stripAnsi(result.error.message));
  } else if (result.signal) {
    const sig = String(result.signal);
    const hint =
      sig === "SIGKILL" ? "（可能超过 120s 超时或被系统终止）" : "";
    const tail = collapseWhitespace(stderrLines.slice(-6).join(" "));
    fullCause = `signal ${sig}${hint}${tail ? `: ${tail}` : ""}`;
  } else {
    const stderrTail = stderrLines.slice(-4).join(" ");
    const stdoutTail = stdoutLines.slice(-2).join(" ");
    fullCause = collapseWhitespace(
      stderrTail || stdoutTail || `status ${result.status}`,
    );
  }
  if (!fullCause) fullCause = `status ${result.status}`;

  const fullTruncated = truncateTrait(fullCause, 1200);
  const shortCause = buildShortCause(fullCause);
  const message =
    `会话转换 ${source}→${target} 失败: ${shortCause}\n` +
    `原因: ${fullTruncated}\n` +
    `日志: ${DEFAULT_SWITCH_HOME}/controller.log`;
  return truncateTrait(message, 1799);
}

function runSessionConvert(source: TeleBoxVersion, target: TeleBoxVersion): void {
  // Always run conversion under mtcute repo (has @mtcute/convert).
  const r = roots();
  const script = path.join(r.mtcute, "src", "utils", "versionSwitchSessionConvert.ts");
  console.log(`[controller] Converting session ${source} → ${target} via ${script}`);
  const result = spawnTsxSync(r.mtcute, script, {
    cwd: r.mtcute,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      SWITCH_SOURCE: source,
      SWITCH_TARGET: target,
      SWITCH_HOME: DEFAULT_SWITCH_HOME,
      TELEBOX_NON_INTERACTIVE: "1",
      TELEBOX_TELEPROTO_ROOT: r.teleproto,
      TELEBOX_MTCUTE_ROOT: r.mtcute,
    },
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (stdout) {
    try { process.stdout.write(stdout); } catch { /* ignore */ }
  }
  if (stderr) {
    try { process.stderr.write(stderr); } catch { /* ignore */ }
  }
  if (result.status !== 0 || result.error || result.signal) {
    throw new Error(formatSessionConvertError(source, target, result));
  }
}

function readJsonConfig(file: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function findSeedConfig(preferVersion?: TeleBoxVersion): Record<string, unknown> | null {
  const r = roots();
  const candidates: string[] = [];
  if (preferVersion) {
    candidates.push(path.join(r[preferVersion], "config.json"));
  }
  for (const root of Object.values(r)) {
    candidates.push(path.join(root, "config.json"));
  }
  const home =
    path.dirname(r.teleproto) === path.dirname(r.mtcute)
      ? path.dirname(r.teleproto)
      : process.env.HOME || "/root";
  candidates.push(
    path.join(home, "telebox", "config.json"),
    path.join(home, "telebox-next", "config.json"),
    path.join(home, "telebox-classic", "config.json"),
    path.join(home, "telebox_mtcute", "config.json"),
  );

  const seen = new Set<string>();
  for (const file of candidates) {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const cfg = readJsonConfig(resolved);
    if (!cfg) continue;
    const apiId = cfg.api_id ?? cfg.apiId;
    const apiHash = cfg.api_hash ?? cfg.apiHash;
    if (apiId != null && apiHash) {
      console.log(`[controller] Seed config from ${resolved}`);
      return cfg;
    }
  }
  return null;
}

function ensureEditionConfig(version: TeleBoxVersion, seedFrom?: TeleBoxVersion): string {
  const repo = roots()[version];
  if (!repo || !fs.existsSync(repo)) {
    throw new Error(`目标版本目录不存在: ${repo || version}`);
  }
  const configPath = path.join(repo, "config.json");
  const existing = readJsonConfig(configPath);
  if (
    existing &&
    (existing.api_id != null || existing.apiId != null) &&
    (existing.api_hash || existing.apiHash)
  ) {
    return configPath;
  }

  const seed = findSeedConfig(seedFrom ?? (version === "mtcute" ? "teleproto" : "mtcute"));
  if (!seed) {
    throw new Error(
      `目标版本缺少 config.json，且无法从当前版本自动生成凭证。\n` +
        `请确认当前运行中的 TeleBox 目录里有 config.json（含 api_id / api_hash）。\n` +
        `目标路径: ${configPath}`,
    );
  }

  const next: Record<string, unknown> = {
    api_id: seed.api_id ?? seed.apiId,
    api_hash: seed.api_hash ?? seed.apiHash,
  };
  for (const key of [
    "proxy",
    "device_model",
    "system_version",
    "app_version",
    "lang_code",
    "system_lang_code",
  ]) {
    if (seed[key] != null) next[key] = seed[key];
  }
  if (existing?.session) next.session = existing.session;
  if (existing?._switchSessionPath) next._switchSessionPath = existing._switchSessionPath;

  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`[controller] Wrote ${configPath} (auto-seeded api credentials)`);
  return configPath;
}

function clearSwitchSessionMarker(version: TeleBoxVersion): void {
  const configPath = path.join(roots()[version], "config.json");
  if (!fs.existsSync(configPath)) return;
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    if ("_switchSessionPath" in config) {
      delete config._switchSessionPath;
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    }
  } catch { /* ignore */ }
}

function injectSessionConfig(version: TeleBoxVersion, extPath: string): void {
  const configPath = ensureEditionConfig(
    version,
    version === "mtcute" ? "teleproto" : "mtcute",
  );
  if (version === "teleproto") {
    const sessionStr = fs.readFileSync(extPath, "utf8").trim();
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config.session = sessionStr;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`[controller] Injected teleproto session into ${configPath}`);
  } else {
    if (!fs.existsSync(extPath)) {
      throw new Error(`外部 session 文件不存在: ${extPath}`);
    }
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config._switchSessionPath = extPath;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`[controller] Injected mtcute session marker → ${extPath}`);
  }
}

// ─── Main orchestration (single rollback flow) ─────────────────────────────

async function main(): Promise<void> {
  fs.mkdirSync(DEFAULT_SWITCH_HOME, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(
      path.join(DEFAULT_SWITCH_HOME, "controller.pid"),
      String(process.pid),
      { mode: 0o600 },
    );
  } catch { /* best-effort pid file */ }

  const skipLogin = process.env.SWITCH_SKIP_LOGIN === "1";
  const envSource = process.env.SWITCH_SOURCE as TeleBoxVersion | undefined;
  const envTarget = process.env.SWITCH_TARGET as TeleBoxVersion | undefined;
  if (
    (envSource !== "teleproto" && envSource !== "mtcute") ||
    (envTarget !== "teleproto" && envTarget !== "mtcute") ||
    envSource === envTarget
  ) {
    throw new Error(
      "Controller requires valid distinct SWITCH_SOURCE + SWITCH_TARGET (teleproto|mtcute).",
    );
  }
  const source: TeleBoxVersion = envSource;
  const target: TeleBoxVersion = envTarget;

  // Pure path resolution — never clones or moves directories.
  const initialLayout = ensureNestedLayout({ prepareMissing: false });
  REPO_ROOTS = { ...initialLayout.roots };

  const progress = new SwitchProgressReporter(source, target);
  markSwitchInProgress({ source, target, reason: "controller" });
  await progress.init();

  const initialState = loadSwitchState(DEFAULT_SWITCH_HOME);
  const chatId = initialState.pendingNotification?.chatId;
  const msgId = initialState.pendingNotification?.msgId;

  let sourceStopped = false;
  let sourceStopAttempted = false;
  let targetStarted = false;
  let dataJournal: PluginDataJournal | null = null;
  let pluginJournal: InstalledPluginJournal | null = null;
  let targetConfigPath = "";
  let targetConfigBackup: Buffer | null = null;
  let targetConfigExisted = false;

  try {
    // ── Prepare target & validate source (no source clone) ──
    await progress.set("layout", "running", `准备 ${PEER_DIR_NAME[target]}…`);
    const targetRoot = prepareEdition(target);
    if (!isRunnableRepo(targetRoot, target)) {
      throw new Error(`目标版本未就绪: ${targetRoot}`);
    }
    let sourceRoot = REPO_ROOTS[source];
    if (!isValidRepo(sourceRoot, source)) {
      sourceRoot = resolveRepoRoot(source);
    }
    if (!isValidRepo(sourceRoot, source)) {
      throw new Error(`源版本仓库无效: ${sourceRoot}`);
    }
    REPO_ROOTS = { ...REPO_ROOTS, [target]: targetRoot, [source]: sourceRoot };

    // Back up target config raw bytes BEFORE any seeding/injection.
    targetConfigPath = path.join(targetRoot, "config.json");
    targetConfigExisted = fs.existsSync(targetConfigPath);
    targetConfigBackup = targetConfigExisted ? fs.readFileSync(targetConfigPath) : null;

    // Seed config.json ASAP so zero-config switch works; stop stale target PM2 first.
    pm2Stop(PM2_NAMES[target]);
    try {
      ensureEditionConfig(target, source);
    } catch (e) {
      console.warn("[controller] early config seed deferred:", e);
    }
    await progress.set("layout", "done", targetRoot);

    // Fast path state sanity when skipLogin requested (external/native both valid).
    if (skipLogin) {
      const targetSession = initialState.sessions[target];
      const ext = resolveExternalSessionPath(target, DEFAULT_SWITCH_HOME) ?? "";
      if (targetSession.kind !== "native" && !ext) {
        throw new Error("SWITCH_SKIP_LOGIN set but no session registered for " + target);
      }
    }

    // ── Step 1: Session convert BEFORE source stop, target PM2 stopped ──
    let extPath = "";
    if (skipLogin) {
      await progress.set("convert", "skip", "已有 session");
      extPath = resolveExternalSessionPath(target, DEFAULT_SWITCH_HOME) ?? "";
    } else {
      await progress.set("convert", "running");
      pm2Stop(PM2_NAMES[target]);
      runSessionConvert(source, target);
      extPath = resolveExternalSessionPath(target, DEFAULT_SWITCH_HOME) ?? "";
      if (!extPath) {
        throw new Error("Session convert succeeded but external session path is missing");
      }
      console.log(`[controller] Converted session ready: ${extPath}`);
      await progress.set("convert", "done");
    }

    // ── Step 2: Match and install plugins (TPM-managed skip if index null) ──
    console.log("[controller] Step 2: Matching plugins...");
    await progress.set("plugins", "running");
    const teleprotoIdxPath = safeResolvePluginIndex("teleproto");
    const mtcuteIdxPath = safeResolvePluginIndex("mtcute");
    const pluginIndexPaths: Record<TeleBoxVersion, string | null> = {
      teleproto: teleprotoIdxPath,
      mtcute: mtcuteIdxPath,
    };
    const sourceIndex = loadPluginIndex(pluginIndexPaths[source]);
    const targetIndex = loadPluginIndex(pluginIndexPaths[target]);
    const targetIdxPath = pluginIndexPaths[target];
    const tpmManaged = !sourceIndex || !targetIndex;
    const targetPluginRepo = targetIdxPath ? targetIdxPath.replace(/\/plugins\.json$/, "") : "";
    const sourceInstalled = listInstalledPlugins(source);
    const targetAvailable = tpmManaged ? [] : listTargetNativePluginNames(targetPluginRepo);

    if (tpmManaged) {
      console.log("[controller] Plugin index unavailable (TPM-managed plugins) — skipping install/archive");
    }
    const plan = resolvePluginPlan({
      sourceIndex,
      targetIndex,
      targetIdxPath,
      sourceInstalled,
      targetAvailable,
    });
    const install = tpmManaged ? [] : plan.install;
    const unavailable = tpmManaged ? [] : plan.unavailable;
    if (!tpmManaged) {
      dropUserSpaceSystemPlugins(sourceRoot);
      dropUserSpaceSystemPlugins(targetRoot);
    }

    const txId = initialState.pendingTransaction ?? String(Date.now());
    const backupRoot = path.join(DEFAULT_SWITCH_HOME, "backups", txId);
    const archiveRoot = path.join(DEFAULT_SWITCH_HOME, "archives", `${source}-to-${target}`, txId);
    let archivedCount = 0;

    if (!tpmManaged && unavailable.length > 0) {
      await progress.set("archive", "running", `${unavailable.length} 个`);
      const report = archiveUnmatchedPlugins({
        names: unavailable,
        sourceVersion: source,
        targetVersion: target,
        sourcePluginsDir: path.join(sourceRoot, "plugins"),
        sourceAssetsRoot: path.join(sourceRoot, "assets"),
        archiveRoot,
      });
      archivedCount = report.entries.length;
      await progress.set("archive", "done", `已保存 ${archivedCount} 个`);
    } else {
      await progress.set(
        "archive",
        "skip",
        tpmManaged ? "插件由 TPM 管理" : "无",
      );
    }

    if (install.length > 0) {
      await progress.set("plugins", "running", `安装 ${install.length} 个…`);
      pluginJournal = await installMatchedPlugins({
        matches: install,
        targetPluginRepo,
        targetPluginsDir: path.join(targetRoot, "plugins"),
        backupRoot: path.join(backupRoot, "plugins"),
      });
      await progress.set("plugins", "done", `已同步 ${install.length} 个`);
    } else {
      await progress.set(
        "plugins",
        tpmManaged ? "skip" : "done",
        tpmManaged ? "TPM 管理插件，跳过" : "无需安装",
      );
    }

    // ── Step 3: Migrate plugin configs ──
    await progress.set("configs", "running");
    const migrateNames = install.map((m) => m.name);
    if (migrateNames.length > 0) {
      dataJournal = executePluginDataMigration({
        plugins: migrateNames,
        sourceAssetsRoot: path.join(sourceRoot, "assets"),
        targetAssetsRoot: path.join(targetRoot, "assets"),
        backupRoot: path.join(backupRoot, "assets"),
      });
      await progress.set("configs", "done", `${dataJournal.entries.length} 项`);
    } else {
      await progress.set("configs", "skip", "无配置可合并");
    }

    // ── Step 4: Write FULL final summary + inject session BEFORE source stop ──
    await progress.set("stop", "running", "即将离线…");
    const summary = buildFinalSwitchSummary({
      source,
      target,
      unavailable,
      archivedCount,
      archiveRoot,
      sourceRoot,
      targetRoot,
      syncedCount: install.length,
    });

    pm2Stop(PM2_NAMES[target]); // ensure target still not holding config/session
    const latestState = loadSwitchState(DEFAULT_SWITCH_HOME);
    const targetSession = latestState.sessions[target];
    if (targetSession.kind === "external" && (extPath || targetSession.path)) {
      injectSessionConfig(target, extPath || targetSession.path);
    } else {
      if (target === "mtcute") clearSwitchSessionMarker(target);
    }

    const preSwitchState = loadSwitchState(DEFAULT_SWITCH_HOME);
    preSwitchState.activeVersion = target;
    preSwitchState.pendingTransaction = null;
    const pn: SwitchNotification | null = preSwitchState.pendingNotification ?? (
      typeof chatId === "number" && typeof msgId === "number"
        ? { chatId, msgId, target }
        : null
    );
    if (pn) {
      preSwitchState.pendingNotification = {
        chatId: pn.chatId,
        msgId: pn.msgId,
        target,
        summary,
      };
    }
    saveSwitchState(preSwitchState, DEFAULT_SWITCH_HOME);

    // Never nest/flatten/move user directories.
    await progress.set("nest", "skip", initialLayout.flat ? "扁平布局" : "保持现有目录布局");

    sourceStopAttempted = true;
    pm2("stop", PM2_NAMES[source]);
    sourceStopped = true;
    console.log(`[controller] Stopped ${source} (${PM2_NAMES[source]})`);
    await progress.set("stop", "done", "源 bot 已离线");

    // ── Step 5: Start target with unique SWITCH_RUN_ID and fresh ready marker ──
    await progress.set("start", "running", PM2_NAMES[target]);
    clearRuntimeReadyMarker(DEFAULT_SWITCH_HOME);
    const runId = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const prevRunId = process.env.SWITCH_RUN_ID;
    process.env.SWITCH_RUN_ID = runId;
    const startWaitMs = Date.now();
    try {
      pm2StartEdition(target, REPO_ROOTS[target], runPm2, getPm2Process);
      targetStarted = true;
    } finally {
      if (prevRunId === undefined) delete process.env.SWITCH_RUN_ID;
      else process.env.SWITCH_RUN_ID = prevRunId;
    }
    await progress.set("start", "done");

    // ── Step 6: Wait for fresh runtime ready marker AND PM2 online ──
    await progress.set("ready", "running", "等待目标连接并加载插件…");
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastOnline = false;
    let lastMarker: RuntimeReadyMarker | null = null;
    let ready = false;
    while (Date.now() < deadline) {
      lastOnline = isPm2Online(PM2_NAMES[target]);
      lastMarker = readRuntimeReadyMarker(DEFAULT_SWITCH_HOME);
      if (
        lastOnline &&
        isTargetReady(lastMarker, {
          version: target,
          runId,
          notBeforeMs: startWaitMs - 1000,
          pm2Online: lastOnline,
        })
      ) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }

    if (!ready) {
      const proc = getPm2Process(PM2_NAMES[target]);
      const pm2Status = proc?.pm2_env?.status ?? "missing";
      const snap = readProgressSnapshot(DEFAULT_SWITCH_HOME);
      const markerHint = lastMarker
        ? `marker={version:${lastMarker.version},runId:${lastMarker.runId},writtenAt:${lastMarker.writtenAt},pid:${lastMarker.pid}}`
        : "marker=none";
      throw new Error(
        `目标版本 ${target} 未在 ${READY_TIMEOUT_MS / 1000}s 内就绪` +
          `（PM2 status=${pm2Status}, online=${lastOnline}, ${markerHint}, progress=${snap?.text?.split("\n")[0] ?? "none"}）`,
      );
    }

    console.log(`[controller] ✅ Switch complete: ${source} → ${target}`);
    await progress.set("ready", "done", "已上线");
    await progress.done("目标版本已上线，正在完成最终通知…");
    clearSwitchInProgress();
    await progress.close();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[controller] Switch failed, rolling back...", err);
    try {
      await progress.fail(msg);
    } catch { /* ignore */ }

    // Best-effort data/plugin journal rollback (independently guarded).
    if (dataJournal) {
      try {
        restorePluginDataMigration(dataJournal);
      } catch (e) {
        console.error("[controller] Rollback data migration failed:", e);
      }
    }
    if (pluginJournal) {
      try {
        restoreInstalledPlugins(pluginJournal);
      } catch (e) {
        console.error("[controller] Rollback installed plugins failed:", e);
      }
    }

    if (targetStarted) {
      try {
        pm2Stop(PM2_NAMES[target]);
      } catch (e) {
        console.error("[controller] Rollback stop target PM2 failed (non-fatal):", e);
      }
    }

    // Always restore target's prior config.json bytes (injection happens before
    // source stop, so even pre-stop failures can leave target config modified).
    if (targetConfigPath) {
      try {
        if (targetConfigBackup !== null) {
          fs.writeFileSync(targetConfigPath, targetConfigBackup);
        } else if (!targetConfigExisted && fs.existsSync(targetConfigPath)) {
          fs.rmSync(targetConfigPath, { force: true });
        }
      } catch (e) {
        console.error("[controller] Restore target config.json failed:", e);
      }
    }

    const restartSource = shouldRestartSource({
      sourceStopped,
      sourceStopAttempted,
      sourcePm2Online: isPm2Online(PM2_NAMES[source]),
    });
    if (restartSource) {
      try {
        pm2StartEdition(source, REPO_ROOTS[source], runPm2, getPm2Process);
        if (isPm2Online(PM2_NAMES[source])) {
          console.log("[controller] ✅ Source restarted after rollback.");
        } else {
          console.error(
            `[controller] Source PM2 ${PM2_NAMES[source]} is NOT online after rollback restart — check PM2 logs!`,
          );
        }
      } catch (e) {
        console.error("[controller] Failed to restart source PM2:", e);
      }
    } else {
      console.log("[controller] Source is online and stop was not attempted — leaving live source running.");
    }

    try {
      const failState = loadSwitchState(DEFAULT_SWITCH_HOME);
      failState.activeVersion = source;
      failState.pendingTransaction = null;
      failState.pendingLogin = null;
      failState.stagedSecrets = {};
      if (restartSource && typeof chatId === "number" && typeof msgId === "number") {
        failState.pendingNotification = {
          chatId,
          msgId,
          target: source,
          failureReason: msg,
        };
      } else {
        // Live source handles progress.fail via pollSwitchProgress; do not leave
        // a pendingNotification that a future unrelated restart would replay.
        failState.pendingNotification = null;
      }
      saveSwitchState(failState, DEFAULT_SWITCH_HOME);
    } catch (e) {
      console.error("[controller] Failed to write failure switch state:", e);
    }

    clearSwitchInProgress();
    try {
      await progress.close();
    } catch { /* ignore */ }
    process.exitCode = 1;
  }
}

function safeResolvePluginIndex(version: TeleBoxVersion): string | null {
  try {
    return resolvePluginIndexPath(version);
  } catch (err) {
    console.warn(
      `[controller] resolvePluginIndexPath(${version}) failed:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

function pm2(action: "stop" | "start" | "restart", name: string): void {
  if (action === "stop") {
    pm2Stop(name);
    return;
  }
  if (action === "start") {
    const version = (Object.entries(PM2_NAMES) as Array<[TeleBoxVersion, string]>).find(
      ([, n]) => n === name,
    )?.[0];
    if (version && REPO_ROOTS) {
      pm2StartEdition(version, REPO_ROOTS[version], runPm2, getPm2Process);
      return;
    }
  }
  runPm2([action, name], `${action} ${name}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[controller] Fatal:", err);
    try { clearSwitchInProgress(); } catch { /* ignore */ }
    // Backstop: never leave machine with zero bots after a pre-loop failure.
    try {
      const srcEnv = process.env.SWITCH_SOURCE;
      const source: TeleBoxVersion =
        srcEnv === "teleproto" || srcEnv === "mtcute"
          ? srcEnv
          : (loadSwitchState(DEFAULT_SWITCH_HOME).activeVersion ?? "mtcute");
      if (REPO_ROOTS && !isPm2Online(PM2_NAMES[source])) {
        pm2StartEdition(source, REPO_ROOTS[source], runPm2, getPm2Process);
      }
    } catch (e) {
      console.error("[controller] Backstop source restart failed:", e);
    }
    process.exit(1);
  });
}
