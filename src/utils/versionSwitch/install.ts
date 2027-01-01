import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { hasUsableNodeModules } from "./paths";

const TELEPROTO_CLONE_URL = "https://github.com/TeleBoxOrg/TeleBox.git";
const MTCUTE_CLONE_URL = "https://github.com/TeleBoxOrg/TeleBox-Next.git";

export function cloneEdition(version: TeleBoxVersion, targetDir: string): void {
  const url = version === "teleproto" ? TELEPROTO_CLONE_URL : MTCUTE_CLONE_URL;
  if (fs.existsSync(targetDir)) {
    const entries = fs.readdirSync(targetDir);
    if (entries.length === 0) fs.rmdirSync(targetDir);
    else if (!fs.existsSync(path.join(targetDir, "package.json"))) {
      throw new Error(
        `目录已存在但不是有效仓库: ${targetDir}\n请删除后重试 .switch go`,
      );
    } else {
      return; // already has package.json — install deps below
    }
  }
  console.log(`[versionSwitch] 克隆 ${version} → ${targetDir}`);
  const clone = spawnSync(
    "git",
    ["clone", "--depth", "1", url, targetDir],
    { stdio: "inherit", timeout: 300_000 },
  );
  if (clone.status !== 0) {
    throw new Error(
      `git clone ${version} 失败。请确认可访问 GitHub 后重试。\n${targetDir}`,
    );
  }
}

interface NpmRunner {
  nodeBin: string;
  npmCliJs: string;
  npmEnv: NodeJS.ProcessEnv;
}

function resolveNpmRunner(): NpmRunner {
  // Invoke npm-cli.js directly via process.execPath so /usr/bin/env node shebang
  // resolution never picks a different Node from PATH.
  const nodeBin = process.execPath;
  const nodeDir = path.dirname(nodeBin);
  const bundledNpmCli = path.resolve(
    nodeDir,
    "..",
    "lib",
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  let npmCliJs = fs.existsSync(bundledNpmCli) ? bundledNpmCli : null;
  if (!npmCliJs) {
    try {
      npmCliJs = require.resolve("npm/bin/npm-cli.js", { paths: [nodeBin] });
    } catch {
      npmCliJs = null;
    }
  }
  if (!npmCliJs) {
    throw new Error(`找不到 npm-cli.js（Node: ${nodeBin}）`);
  }
  return {
    nodeBin,
    npmCliJs,
    npmEnv: {
      ...process.env,
      PATH: `${nodeDir}:${process.env.PATH || ""}`,
      // Ensure npm uses the same node version as the controller
      NODE: nodeBin,
    },
  };
}

const BETTER_SQLITE3_PACKAGE = "better-sqlite3";

function addPackageDir(out: string[], dir: string): void {
  try {
    if (!fs.existsSync(path.join(dir, "package.json"))) return;
    const resolved = path.resolve(dir);
    if (!out.includes(resolved)) out.push(resolved);
  } catch {
    /* ignore unreadable dirs */
  }
}

/**
 * Collect absolute better-sqlite3 package directories that contain package.json
 * (root install plus nested copies under scoped/unscoped packages).
 */
export function collectBetterSqlite3Dirs(repo: string): string[] {
  const out: string[] = [];
  const nodeModules = path.join(repo, "node_modules");
  if (!fs.existsSync(nodeModules)) return out;

  addPackageDir(out, path.join(nodeModules, BETTER_SQLITE3_PACKAGE));

  const scanNested = (pkgDir: string): void => {
    addPackageDir(
      out,
      path.join(pkgDir, "node_modules", BETTER_SQLITE3_PACKAGE),
    );
  };

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(nodeModules, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const pkgDir = path.join(nodeModules, entry.name);
    if (entry.name.startsWith("@")) {
      let scoped: fs.Dirent[] = [];
      try {
        scoped = fs.readdirSync(pkgDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of scoped) {
        if (!child.isDirectory()) continue;
        scanNested(path.join(pkgDir, child.name));
      }
    } else {
      scanNested(pkgDir);
    }
  }
  return out;
}

const NATIVE_PROBE_SCRIPT = `
const dirs = process.argv.slice(1);
for (const dir of dirs) {
  const Database = require(dir);
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t(x)");
  db.close();
}
`;

const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function flattenOutput(value: unknown): string {
  const raw =
    typeof value === "string"
      ? value
      : Buffer.isBuffer(value)
        ? value.toString("utf8")
        : value == null
          ? ""
          : String(value);
  return stripAnsi(raw).replace(/\s+/g, " ").trim();
}

interface NativeCompatOptions {
  spawnSyncImpl?: typeof spawnSync;
}

interface ProbeFailure {
  message: string;
  stderr: string;
}

function probeNativeModules(
  repo: string,
  dirs: string[],
  spawnImpl: typeof spawnSync,
): ProbeFailure | null {
  const res = spawnImpl(
    process.execPath,
    ["-e", NATIVE_PROBE_SCRIPT, ...dirs],
    {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
    },
  );
  if (res.status === 0 && !res.error) return null;
  const parts: string[] = [];
  if (res.error) parts.push(res.error.message);
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  if (stderr.trim()) parts.push(stderr);
  else if (stdout.trim()) parts.push(stdout);
  if (res.signal) parts.push(`signal ${res.signal}`);
  return {
    message: flattenOutput(parts.join(" ")) || `status ${res.status}`,
    stderr: flattenOutput(stderr || stdout),
  };
}

function rebuildBetterSqlite3(
  repo: string,
  label: string,
  args: string[],
  spawnImpl: typeof spawnSync,
): ProbeFailure | null {
  const { nodeBin, npmCliJs, npmEnv } = resolveNpmRunner();
  console.log(`[versionSwitch] npm ${args.join(" ")} (${label})…`);
  const res = spawnImpl(nodeBin, [npmCliJs, ...args], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 300_000,
    killSignal: "SIGKILL",
    env: npmEnv,
  });
  if (res.status === 0 && !res.error) return null;
  const parts: string[] = [];
  if (res.error) parts.push(res.error.message);
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  if (stderr.trim()) parts.push(stderr);
  else if (stdout.trim()) parts.push(stdout);
  if (res.signal) parts.push(`signal ${res.signal}`);
  return {
    message: flattenOutput(parts.join(" ")) || `status ${res.status}`,
    stderr: flattenOutput(stderr || stdout),
  };
}

/**
 * Verify native better-sqlite3 copies under repo load with process.execPath and
 * rebuild them when the Node ABI differs (e.g. node_modules installed under
 * another Node version). No-op when the repo has no better-sqlite3 package.
 */
export function ensureNativeModulesCompatible(
  repo: string,
  label = path.basename(repo),
  options: NativeCompatOptions = {},
): void {
  const dirs = collectBetterSqlite3Dirs(repo);
  if (dirs.length === 0) return;
  const spawnImpl = options.spawnSyncImpl ?? spawnSync;

  const first = probeNativeModules(repo, dirs, spawnImpl);
  if (!first) return;

  let last = first;
  const targeted = rebuildBetterSqlite3(
    repo,
    label,
    ["rebuild", BETTER_SQLITE3_PACKAGE],
    spawnImpl,
  );
  if (targeted) console.warn(`[versionSwitch] npm rebuild better-sqlite3 失败: ${targeted.message}`);
  const afterTargeted = probeNativeModules(repo, dirs, spawnImpl);
  if (!afterTargeted) return;
  last = afterTargeted;

  const full = rebuildBetterSqlite3(repo, label, ["rebuild"], spawnImpl);
  if (full) console.warn(`[versionSwitch] npm rebuild 失败: ${full.message}`);
  const afterFull = probeNativeModules(repo, dirs, spawnImpl);
  if (!afterFull) return;
  last = afterFull;

  const tail = summarizeFailureOutput(last.stderr || last.message);
  throw new Error(
    `原生模块 better-sqlite3 与当前 Node 不兼容（${repo}，Node ${process.versions.node}，ABI ${process.versions.modules}）：${tail}`,
  );
}

function summarizeFailureOutput(text: string, max = 400): string {
  if (text.length <= max) return text;
  const headLen = 160;
  const tailLen = max - headLen - 3;
  return `${text.slice(0, headLen)} … ${text.slice(-tailLen)}`;
}

export function ensureNpmInstall(repo: string, label: string): void {
  const pkg = path.join(repo, "package.json");
  if (!fs.existsSync(pkg)) {
    throw new Error(`缺少 package.json: ${repo}`);
  }
  const nodeModules = path.join(repo, "node_modules");
  // Placeholder node_modules (e.g. only .gitkeep) blocks install — remove it
  if (fs.existsSync(nodeModules) && !hasUsableNodeModules(repo)) {
    console.log(`[versionSwitch] 清理无效 node_modules (${label})`);
    fs.rmSync(nodeModules, { recursive: true, force: true });
  }
  if (!hasUsableNodeModules(repo)) {
    console.log(`[versionSwitch] npm install (${label})…`);
    const { nodeBin, npmCliJs, npmEnv } = resolveNpmRunner();
    const install = spawnSync(nodeBin, [npmCliJs, "install"], {
      cwd: repo,
      stdio: "inherit",
      timeout: 600_000,
      killSignal: "SIGKILL",
      env: npmEnv,
    });
    if (install.status !== 0) {
      throw new Error(`npm install 失败: ${repo}`);
    }

    // npm 11+ require approve-scripts for native build packages
    console.log(`[versionSwitch] npm approve-scripts (${label})…`);
    const approve = spawnSync(
      nodeBin,
      [npmCliJs, "approve-scripts", "--allow-scripts-pending"],
      {
        cwd: repo,
        stdio: "inherit",
        timeout: 60_000,
        killSignal: "SIGKILL",
        env: npmEnv,
      },
    );
    if (approve.status !== 0) {
      console.warn(`[versionSwitch] npm approve-scripts 返回非零码 (${approve.status}): ${repo} — 继续尝试`);
    }

    if (!hasUsableNodeModules(repo)) {
      throw new Error(`npm install 后仍无可用依赖: ${repo}`);
    }
  }
  ensureNativeModulesCompatible(repo, label);
}
