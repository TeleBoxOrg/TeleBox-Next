import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
  type StdioOptions,
} from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { isRunnableRepo } from "./paths";

function esbuildRegisterPath(repoRoot: string): string {
  const file = path.join(repoRoot, "scripts", "esbuild-register.cjs");
  if (!fs.existsSync(file)) {
    throw new Error(`缺少 ${file}（不要依赖 PATH 中的 tsx/npx）`);
  }
  return file;
}

function resolveScriptPath(repoRoot: string, script: string): string {
  return path.isAbsolute(script) ? script : path.join(repoRoot, script);
}

/**
 * Direct node argv for running a TS script without scripts/run-tsx.cjs
 * (which precompiles plugins when .plugin-cache is cold and spawns a grandchild).
 * Order matters: mtcute ESM resolve hook must load before tsconfig-paths/app code.
 */
export function buildDirectNodeArgs(repoRoot: string, scriptPath: string): string[] {
  const args: string[] = [];
  const mtcuteHook = path.join(repoRoot, "scripts", "mtcute-esm-resolve.cjs");
  if (fs.existsSync(mtcuteHook)) {
    args.push("-r", mtcuteHook);
  }
  let tsconfigPaths = "tsconfig-paths/register";
  try {
    tsconfigPaths = require.resolve("tsconfig-paths/register", {
      paths: [repoRoot, __dirname],
    });
  } catch { /* fall back to bare specifier resolved via NODE_PATH/preloads */ }
  args.push("-r", tsconfigPaths, "-r", esbuildRegisterPath(repoRoot), scriptPath);
  return args;
}

function cleanChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (!env.PATH) env.PATH = process.env.PATH || "/usr/bin:/bin";
  const opts = (env.NODE_OPTIONS || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .filter(
      (opt) =>
        !opt.startsWith("--max-old-space-size") &&
        !opt.startsWith("--max-semi-space-size") &&
        !opt.startsWith("--localstorage-file="),
    );
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) {
    const homeDir = baseEnv.HOME || os.homedir();
    const lsFile =
      baseEnv.TB_LOCALSTORAGE_FILE ||
      path.join(
        baseEnv.XDG_CACHE_HOME || path.join(homeDir, ".cache"),
        "telebox",
        "node-localstorage",
      );
    try {
      fs.mkdirSync(path.dirname(lsFile), { recursive: true });
    } catch { /* ignore */ }
    opts.push(`--localstorage-file=${lsFile}`);
  }
  if (opts.length > 0) env.NODE_OPTIONS = opts.join(" ");
  else delete env.NODE_OPTIONS;
  return env;
}

export interface SpawnTsxOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  timeout?: number;
  detached?: boolean;
  pidFile?: string;
  maxBuffer?: number;
  encoding?: BufferEncoding;
  killSignal?: NodeJS.Signals;
}

export function spawnTsxSync(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): SpawnSyncReturns<Buffer | string> {
  const scriptPath = resolveScriptPath(repoRoot, script);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  const args = buildDirectNodeArgs(repoRoot, scriptPath);
  return spawnSync(process.execPath, args, {
    cwd: options.cwd ?? repoRoot,
    env: cleanChildEnv(options.env ?? process.env),
    stdio: options.stdio ?? "inherit",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    encoding: options.encoding,
    killSignal: options.killSignal ?? "SIGKILL",
  }) as SpawnSyncReturns<Buffer | string>;
}

/**
 * Deterministic double-fork bootstrap. The short-lived bootstrap spawns the real
 * controller in a new session (detached:true), atomically writes the real PID,
 * unrefs the child and exits. The controller is reparented away from the bot's
 * process tree and session, so PM2 kill_tree / setsid double-fork cannot orphan it
 * to a dead intermediate pid.
 */
const DOUBLE_FORK_BOOTSTRAP = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = JSON.parse(process.env.__SWITCH_NODE_ARGS || '[]');
const cwd = process.env.__SWITCH_CWD || process.cwd();
const pidFile = process.env.__SWITCH_PID_FILE || '';
const env = { ...process.env };
delete env.__SWITCH_NODE_ARGS;
delete env.__SWITCH_CWD;
delete env.__SWITCH_PID_FILE;
const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'inherit' });
child.on('error', (err) => {
  console.error('[switch-bootstrap] spawn failed:', err.message);
  process.exit(1);
});
child.on('spawn', () => {
  if (pidFile) {
    try {
      fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
      const tmp = pidFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, String(child.pid), { mode: 0o600 });
      fs.renameSync(tmp, pidFile);
    } catch (e) {
      console.error('[switch-bootstrap] pid write failed:', e && e.message);
    }
  }
  child.unref();
  process.exit(0);
});
`;

export function spawnTsxDetached(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): ChildProcess {
  const scriptPath = resolveScriptPath(repoRoot, script);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  const nodeArgs = buildDirectNodeArgs(repoRoot, scriptPath);
  const cwd = options.cwd ?? repoRoot;
  const env = cleanChildEnv(options.env ?? process.env);
  const pidFile = options.pidFile ?? env.SWITCH_CONTROLLER_PID_FILE;

  const bootstrapEnv: NodeJS.ProcessEnv = {
    ...env,
    __SWITCH_NODE_ARGS: JSON.stringify(nodeArgs),
    __SWITCH_CWD: cwd,
  };
  if (pidFile) bootstrapEnv.__SWITCH_PID_FILE = pidFile;
  else delete bootstrapEnv.__SWITCH_PID_FILE;

  const child = spawn(process.execPath, ["-e", DOUBLE_FORK_BOOTSTRAP], {
    cwd,
    env: bootstrapEnv,
    stdio: options.stdio ?? "ignore",
  });

  child.on("error", (err: Error) => {
    console.error(
      `[versionSwitch] failed to spawn ${scriptPath}:`,
      err.message,
    );
  });
  return child;
}

export const PM2_PROCESS_NAMES: Record<TeleBoxVersion, string> = {
  teleproto: "telebox",
  mtcute: "telebox-next",
};

/**
 * Start (or recreate) PM2 process for an edition with --cwd = edition root.
 */
export function pm2StartEdition(
  version: TeleBoxVersion,
  repoRoot: string,
  runPm2: (args: string[], label: string) => void,
  getPm2Process: (name: string) => unknown,
): void {
  const name = PM2_PROCESS_NAMES[version];
  if (!isRunnableRepo(repoRoot, version)) {
    throw new Error(`PM2 start: 仓库未就绪（缺依赖） ${repoRoot} (${version})`);
  }
  if (getPm2Process(name)) {
    runPm2(["delete", name], `delete stale ${name}`);
  }
  // Also drop mis-pointed "telebox" if starting mtcute from old flat cwd, etc.
  const quotedNode = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  const command = `exec ${quotedNode} scripts/run-tsx.cjs ./src/index.ts`;
  // mtcute: heap=512MB + RSS threshold=768MB → PM2 restart at 768M
  // teleproto: heap=192MB + RSS threshold=512MB → PM2 restart at 512M
  const maxMemRestart = version === "mtcute" ? "768M" : "512M";
  // Sanitize NODE_OPTIONS: the controller may be spawned from the peer
  // edition's PM2 process tree (setsid detach) and inherit its V8 tuning
  // (e.g. mtcute's --max-semi-space-size=128). PM2 bakes the inherited
  // env into the new process, where it combines with run-tsx's own flags
  // into duplicate/contradictory heap limits → FATAL OOM loop at startup.
  // Strip peer-edition V8 tuning here so the child starts from a clean
  // slate; run-tsx.cjs re-adds its own correct flags.
  const savedNodeOptions = process.env.NODE_OPTIONS;
  if (savedNodeOptions) {
    process.env.NODE_OPTIONS = savedNodeOptions
      .replace(/--max-old-space-size=\d+/g, "")
      .replace(/--max-semi-space-size=\d+/g, "")
      .replace(/--localstorage-file=\S+/g, "")
      .trim();
    if (!process.env.NODE_OPTIONS) delete process.env.NODE_OPTIONS;
  }
  try {
    runPm2(
      [
        "start",
        "bash",
        "--name",
        name,
        "--cwd",
        repoRoot,
        "--time",
        "--max-memory-restart",
        maxMemRestart,
        "--restart-delay",
        "5000",
        "--",
        "-lc",
        command,
      ],
      `start ${name} cwd=${repoRoot}`,
    );
  } finally {
    if (savedNodeOptions !== undefined) {
      process.env.NODE_OPTIONS = savedNodeOptions;
    } else {
      delete process.env.NODE_OPTIONS;
    }
  }
}
