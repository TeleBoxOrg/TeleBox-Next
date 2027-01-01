#!/usr/bin/env node
/**
 * Session conversion for version switch (teleproto ↔ mtcute).
 *
 * Replaces the old re-login path: auth keys are converted offline via
 * @mtcute/convert (GramJS/teleproto StringSession ↔ mtcute storage).
 *
 * Always run from the mtcute repo (needs @mtcute/* + @mtcute/convert).
 * Native mtcute modules are loaded lazily so config/session validation and
 * clear native ABI diagnostics work even when better-sqlite3 is mismatched.
 *
 * Usage:
 *   SWITCH_SOURCE=teleproto SWITCH_TARGET=mtcute node scripts/run-tsx.cjs src/utils/versionSwitchSessionConvert.ts
 *   SWITCH_SOURCE=mtcute SWITCH_TARGET=teleproto node scripts/run-tsx.cjs src/utils/versionSwitchSessionConvert.ts
 *
 * Env:
 *   SWITCH_SOURCE / SWITCH_TARGET — required
 *   SWITCH_HOME — optional, default ~/.telebox-switch
 *   TELEBOX_TELEPROTO_ROOT / TELEBOX_MTCUTE_ROOT — repo roots provided by controller
 *   TELEBOX_SOURCE_CONFIG — optional explicit teleproto config.json path
 *   TELEBOX_MTCUTE_SESSION_DB — optional explicit mtcute session db path
 */
import fs from "fs";
import net from "net";
import path from "path";
import os from "os";
import type { TelegramClient } from "@mtcute/node";
import {
  loadSwitchState,
  saveSwitchState,
  DEFAULT_SWITCH_HOME,
} from "./versionSwitchState";
import type { TeleBoxVersion } from "./versionSwitchState";
import { resolveRepoRoot } from "./versionSwitchPaths";

interface ParsedTeleprotoSession {
  dcId: number;
  ipAddress: string;
  ipv6: boolean;
  port: number;
  authKey: Uint8Array;
}

function formatIpv6(bytes: Buffer): string {
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push(bytes.readUInt16BE(i * 2));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen >= 2) {
    const head = hex.slice(0, bestStart).join(":");
    const tail = hex.slice(bestStart + bestLen).join(":");
    return `${head}::${tail}`;
  }
  return hex.join(":");
}

/**
 * Parse teleproto/Telethon/GramJS StringSession (version "1" prefix).
 * Supports teleproto length-prefixed sessions and packed raw IPv4/IPv6
 * Telethon sessions (which @mtcute/convert's parser cannot parse).
 */
export function parseTeleprotoSession(session: string): ParsedTeleprotoSession {
  const trimmed = typeof session === "string" ? session.trim() : "";
  if (!trimmed || trimmed[0] !== "1") {
    throw new Error("teleproto session 格式无效：须为以 1 开头的 StringSession");
  }
  const body = trimmed
    .slice(1)
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const buf = Buffer.from(body, "base64");
  if (buf.length === 0) {
    throw new Error("teleproto session 格式无效：base64 解码为空");
  }

  const finalize = (
    dcId: number,
    ip: string,
    expectedIpv6: boolean,
    port: number,
    authKey: Buffer,
  ): ParsedTeleprotoSession | null => {
    if (!Number.isInteger(dcId) || dcId < 1 || dcId > 255) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (authKey.length !== 256) return null;
    const ipVersion = net.isIP(ip);
    if (ipVersion === 0) return null;
    if (expectedIpv6 && ipVersion !== 6) return null;
    if (!expectedIpv6 && ipVersion !== 4) return null;
    return {
      dcId,
      ipAddress: ip,
      ipv6: expectedIpv6,
      port,
      authKey: new Uint8Array(authKey),
    };
  };

  // 1) Length-prefixed: dcId(1) + ipLen(2 BE) + ip(ipLen) + port(2 BE) + key(256)
  if (buf.length >= 261) {
    const ipLen = buf.readUInt16BE(1);
    if (ipLen >= 1 && ipLen <= 128 && buf.length === 3 + ipLen + 2 + 256) {
      const ip = buf.toString("utf8", 3, 3 + ipLen);
      const ipVersion = net.isIP(ip);
      if (ipVersion !== 0) {
        const port = buf.readUInt16BE(3 + ipLen);
        const authKey = buf.subarray(5 + ipLen);
        const result = finalize(buf[0], ip, ipVersion === 6, port, authKey);
        if (result) return result;
      }
    }
  }

  // 2) Packed raw IPv4 (Telethon IPv4 / classic GramJS, 263 bytes)
  if (buf.length === 263) {
    const ip = `${buf[1]}.${buf[2]}.${buf[3]}.${buf[4]}`;
    const port = buf.readUInt16BE(5);
    const authKey = buf.subarray(7, 263);
    const result = finalize(buf[0], ip, false, port, authKey);
    if (result) return result;
  }

  // 3) Packed raw IPv6 (Telethon IPv6, 275 bytes)
  if (buf.length === 275) {
    const ip = formatIpv6(buf.subarray(1, 17));
    const port = buf.readUInt16BE(17);
    const authKey = buf.subarray(19, 275);
    const result = finalize(buf[0], ip, true, port, authKey);
    if (result) return result;
  }

  throw new Error(
    `teleproto session 无法解析：解码后长度 ${buf.length} 字节不符合受支持的格式或字段无效`,
  );
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

interface MtcuteModules {
  TelegramClient: typeof import("@mtcute/node").TelegramClient;
  convertFromGramjsSession: typeof import("@mtcute/convert").convertFromGramjsSession;
  convertToGramjsSession: typeof import("@mtcute/convert").convertToGramjsSession;
}

async function loadMtcuteModules(): Promise<MtcuteModules> {
  try {
    const [nodeMod, convertMod] = await Promise.all([
      import("@mtcute/node"),
      import("@mtcute/convert"),
    ]);
    return {
      TelegramClient: nodeMod.TelegramClient,
      convertFromGramjsSession: convertMod.convertFromGramjsSession,
      convertToGramjsSession: convertMod.convertToGramjsSession,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const detail = stripAnsi(raw).replace(/\s+/g, " ").trim();
    throw new Error(
      `原生模块加载失败（Node ${process.version}, ABI ${process.versions.modules}）: ${detail}。请在本目录用当前 Node 执行 npm rebuild better-sqlite3`,
    );
  }
}

function resolveRoot(version: TeleBoxVersion): string {
  const envKey =
    version === "teleproto" ? "TELEBOX_TELEPROTO_ROOT" : "TELEBOX_MTCUTE_ROOT";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  try {
    return resolveRepoRoot(version);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无法解析 ${version} 根目录（未设置 ${envKey}）: ${msg}`);
  }
}

/**
 * Consistent online SQLite snapshot of srcDbPath into destDbPath using SQLite
 * backup API (node:sqlite backup) so an open writer's WAL pages are included
 * atomically. Falls back to file copy only if node:sqlite/backup fails.
 */
export async function snapshotSqliteDb(
  srcDbPath: string,
  destDbPath: string,
): Promise<void> {
  if (!fs.existsSync(srcDbPath)) {
    throw new Error(`SQLite source db not found: ${srcDbPath}`);
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${destDbPath}${suffix}`, { force: true });
    } catch { /* ignore */ }
  }
  fs.mkdirSync(path.dirname(destDbPath), { recursive: true, mode: 0o700 });

  try {
    const { DatabaseSync, backup } = require("node:sqlite") as typeof import("node:sqlite");
    // Prefer readOnly handle; fallback to read-write open (backup API only reads).
    let lastErr: unknown = null;
    for (const readOnly of [true, false]) {
      let src: InstanceType<typeof DatabaseSync> | null = null;
      try {
        src = new DatabaseSync(srcDbPath, readOnly ? { readOnly: true } : {});
        await backup(src, destDbPath);
        return;
      } catch (err) {
        lastErr = err;
        for (const suffix of ["", "-wal", "-shm"]) {
          try { fs.rmSync(`${destDbPath}${suffix}`, { force: true }); } catch { /* ignore */ }
        }
      } finally {
        try { src?.close(); } catch { /* ignore */ }
      }
    }
    console.warn(
      `[session-convert] node:sqlite backup failed (${lastErr instanceof Error ? lastErr.message : lastErr}), falling back to file copy`,
    );
  } catch (err) {
    console.warn(
      `[session-convert] node:sqlite unavailable (${err instanceof Error ? err.message : err}), falling back to file copy`,
    );
  }

  fs.copyFileSync(srcDbPath, destDbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${srcDbPath}${suffix}`;
    if (fs.existsSync(side)) {
      try {
        fs.copyFileSync(side, `${destDbPath}${suffix}`);
      } catch { /* ignore */ }
    }
  }
}

async function destroyClientBounded(client: TelegramClient, ms = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.destroy().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function atomicWrite(file: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, mode);
}

function readConfigFile(file: string, label: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无法读取${label}配置 (${file}): ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${label}配置 JSON 解析失败 (${file}): ${msg}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}配置格式无效 (${file}): 需为 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

function resolveSourceConfigPath(teleprotoRoot: string): string {
  const envPath = process.env.TELEBOX_SOURCE_CONFIG?.trim();
  if (envPath) {
    const resolved = path.resolve(envPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`TELEBOX_SOURCE_CONFIG=${envPath} 指向的配置文件不存在: ${resolved}`);
    }
    return resolved;
  }
  const candidate = path.resolve(path.join(teleprotoRoot, "config.json"));
  if (fs.existsSync(candidate)) return candidate;
  throw new Error(`找不到源版本 config.json（已尝试: ${candidate}）`);
}

function resolveTeleprotoStringSession(config: Record<string, unknown>): string {
  const session = typeof config.session === "string" ? config.session.trim() : "";
  if (!session || session[0] !== "1") {
    throw new Error("teleproto session 格式无效：须为以 1 开头的 StringSession");
  }
  return session;
}

function readApiCredentials(
  config: Record<string, unknown> | null,
  file: string,
  label = "配置文件",
): { apiId: number; apiHash: string } {
  if (!config) {
    throw new Error(`${label}缺失: ${file}`);
  }
  const apiId = Number(config.api_id ?? config.apiId);
  const apiHash = String(config.api_hash ?? config.apiHash ?? "");
  if (!Number.isFinite(apiId) || apiId <= 0 || !apiHash.trim()) {
    throw new Error(`api_id/api_hash 缺失或无效: ${file}`);
  }
  return { apiId, apiHash: apiHash.trim() };
}

function resolveMtcuteSessionDb(
  repo: string,
  config: Record<string, unknown> | null,
): string {
  const tried: string[] = [];
  const switchPath = config?._switchSessionPath;
  if (typeof switchPath === "string" && switchPath.trim()) {
    const resolved = path.resolve(switchPath);
    tried.push(resolved);
    if (fs.existsSync(resolved)) return resolved;
  }
  const envDb = process.env.TELEBOX_MTCUTE_SESSION_DB?.trim();
  if (envDb) {
    const resolved = path.resolve(envDb);
    tried.push(resolved);
    if (fs.existsSync(resolved)) return resolved;
  }
  const native = path.join(repo, "session.db");
  tried.push(native);
  if (fs.existsSync(native)) return native;
  throw new Error(`mtcute session.db 不存在（已尝试: ${tried.join(", ")}）`);
}

/**
 * teleproto StringSession → mtcute SQLite session file.
 * Uses @mtcute/convert.convertFromGramjsSession + client.importSession(force).
 */
async function convertTeleprotoToMtcute(
  gramjsSession: string,
  outDb: string,
  api: { apiId: number; apiHash: string },
): Promise<{ userId: string }> {
  // Validate session before touching native modules or output DB.
  const parsedSession = parseTeleprotoSession(gramjsSession);
  const { TelegramClient, convertFromGramjsSession } = await loadMtcuteModules();
  const sessionData = convertFromGramjsSession(parsedSession);

  // Fresh DB for conversion target
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${outDb}${suffix}`, { force: true });
    } catch {
      /* ok */
    }
  }
  fs.mkdirSync(path.dirname(outDb), { recursive: true, mode: 0o700 });

  const client = new TelegramClient({
    apiId: api.apiId,
    apiHash: api.apiHash,
    storage: outDb,
  });

  try {
    await client.importSession(sessionData, true);
    // self may be missing from GramJS string — leave empty; runtime will fill after connect
    let userId = "converted";
    try {
      const self = await client.storage.self.fetch();
      if (self?.userId != null) userId = String(self.userId);
    } catch {
      /* optional */
    }
    return { userId };
  } finally {
    await destroyClientBounded(client);
  }
}

/**
 * mtcute SQLite session → teleproto/GramJS StringSession string.
 */
async function convertMtcuteToTeleproto(
  sessionDb: string,
  api: { apiId: number; apiHash: string },
): Promise<{ session: string; userId: string }> {
  if (!fs.existsSync(sessionDb)) {
    throw new Error(`mtcute session db not found: ${sessionDb}`);
  }
  const { TelegramClient, convertToGramjsSession } = await loadMtcuteModules();

  // Snapshot via SQLite online backup API so a LIVE source writer's WAL is
  // captured consistently (never torn multi-file copy), then open the temp copy.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telebox-sess-"));
  const tmpDb = path.join(tmpDir, "session.db");
  try {
    await snapshotSqliteDb(sessionDb, tmpDb);

    const client = new TelegramClient({
      apiId: api.apiId,
      apiHash: api.apiHash,
      storage: tmpDb,
    });

    try {
      const mtcuteString = await client.exportSession();
      const gramjs = convertToGramjsSession(mtcuteString);
      let userId = "converted";
      try {
        const self = await client.storage.self.fetch();
        if (self?.userId != null) userId = String(self.userId);
      } catch {
        /* optional */
      }
      return { session: gramjs, userId };
    } finally {
      await destroyClientBounded(client);
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ok */
    }
  }
}

export async function convertSessionForSwitch(
  source: TeleBoxVersion,
  target: TeleBoxVersion,
  home = DEFAULT_SWITCH_HOME,
): Promise<{ path: string; userId: string }> {
  if (source === target) {
    throw new Error(`source and target are the same: ${source}`);
  }

  const sessionDir = path.join(home, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  if (source === "teleproto" && target === "mtcute") {
    const teleprotoRoot = resolveRoot("teleproto");
    const configPath = resolveSourceConfigPath(teleprotoRoot);
    const config = readConfigFile(configPath, "teleproto");
    const gramjs = resolveTeleprotoStringSession(config);
    const api = readApiCredentials(config, configPath, "teleproto 配置");
    const outDb = path.join(sessionDir, "mtcute.db");
    console.error(`[session-convert] teleproto StringSession → ${outDb}`);
    const { userId } = await convertTeleprotoToMtcute(gramjs, outDb, api);
    console.error(`[session-convert] ✅ mtcute session written (userId=${userId})`);
    return { path: outDb, userId };
  }

  if (source === "mtcute" && target === "teleproto") {
    const mtcuteRoot = resolveRoot("mtcute");
    const configPath = path.join(mtcuteRoot, "config.json");
    let config: Record<string, unknown> | null = null;
    if (fs.existsSync(configPath)) {
      config = readConfigFile(configPath, "mtcute ");
    }
    const sessionDb = resolveMtcuteSessionDb(mtcuteRoot, config);
    const api = readApiCredentials(config, configPath, "mtcute 配置");
    const outFile = path.join(sessionDir, "teleproto.session");
    console.error(`[session-convert] mtcute ${sessionDb} → ${outFile}`);
    const { session, userId } = await convertMtcuteToTeleproto(sessionDb, api);
    atomicWrite(outFile, session, 0o600);
    console.error(`[session-convert] ✅ teleproto StringSession written (userId=${userId})`);
    return { path: outFile, userId };
  }

  throw new Error(`Unsupported conversion ${source} → ${target}`);
}

async function main(): Promise<void> {
  const source = process.env.SWITCH_SOURCE as TeleBoxVersion | undefined;
  const target = process.env.SWITCH_TARGET as TeleBoxVersion | undefined;
  const home = process.env.SWITCH_HOME || DEFAULT_SWITCH_HOME;

  if (!source || !target) {
    throw new Error("SWITCH_SOURCE and SWITCH_TARGET are required");
  }
  if (source !== "teleproto" && source !== "mtcute") {
    throw new Error(`Invalid SWITCH_SOURCE: ${source}`);
  }
  if (target !== "teleproto" && target !== "mtcute") {
    throw new Error(`Invalid SWITCH_TARGET: ${target}`);
  }

  const result = await convertSessionForSwitch(source, target, home);

  const state = loadSwitchState(home);
  state.sessions[target] = {
    kind: "external",
    path: result.path,
    userId: result.userId,
  };
  state.pendingLogin = null;
  state.stagedSecrets = {};
  saveSwitchState(state, home);
  console.error(
    `[session-convert] state.sessions.${target} = external (${result.path})`,
  );
}

if (require.main === module) {
  main()
    .then(() => {
      // Explicit exit so lingering SQLite/worker handles never stall controller.
      process.exit(0);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[session-convert] Fatal:", message);
      if (err instanceof Error && err.stack) {
        console.error(err.stack.split("\n").slice(1, 5).join("\n"));
      }
      process.exit(1);
    });
}
