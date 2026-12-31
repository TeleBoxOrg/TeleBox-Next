'use strict';
/**
 * Node 22+ exposes global localStorage backed by --localstorage-file.
 * teleproto → store2 touches localStorage at load time; without a valid path,
 * Node warns. tsx may spawn child processes that only inherit env, not
 * the parent argv flag — so this sets NODE_OPTIONS (merged with any existing).
 *
 * Only applies the flag on Node.js 22+, as it causes errors on earlier versions.
 * Override file path with TB_LOCALSTORAGE_FILE.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.join(__dirname, '..');
const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
const defaultFile = path.join(cacheBase, 'telebox', 'node-localstorage');
const lsFile = process.env.TB_LOCALSTORAGE_FILE || defaultFile;

fs.mkdirSync(path.dirname(lsFile), { recursive: true });

// Check Node.js version - --localstorage-file requires Node 22+
const nodeVersion = process.versions.node.split('.').map(Number);
const majorVersion = nodeVersion[0];

const esbuildRegister = path.join(__dirname, 'esbuild-register.cjs');
// @mtcute ESM resolution hook — must load BEFORE app code so every
// require('@mtcute/*') from project files hits the ESM builds.
const mtcuteEsmHook = path.join(__dirname, 'mtcute-esm-resolve.cjs');
const entryArgs = process.argv.slice(2);
if (entryArgs.length === 0) {
  console.error('usage: node scripts/run-tsx.cjs <script.ts> [args...]');
  process.exit(1);
}

const env = { ...process.env };

// Only add --localstorage-file for Node.js 22+
if (majorVersion >= 22) {
  const flag = `--localstorage-file=${lsFile}`;
  const existing = (env.NODE_OPTIONS || '').trim().split(/\s+/).filter(Boolean)
    .filter((opt) => !opt.startsWith('--localstorage-file='));
  existing.push(flag);
  env.NODE_OPTIONS = existing.join(' ');
}

// Limit V8 heap to 512 MB — gives headroom for 125+ plugins + mtcute runtime.
// Without this, V8 can grow heap unbounded (observed 400+ MB RSS during
// active channel hours). The native AES-IGE provider removes the WASM
// linear memory (~100 MB) and mem.slice() churn.
// 256 MB was too tight (heap hit 246/256 MB under load). 512 MB gives safety
// margin while PM2's max-memory-restart=768M still guards against RSS runaway.
// Replace any existing --max-old-space-size to ensure our value takes effect.
const heapFlag = '--max-old-space-size=512';
let existingOpts = (env.NODE_OPTIONS || '').trim();
existingOpts = existingOpts.replace(/--max-old-space-size=\d+/g, '').trim();
env.NODE_OPTIONS = existingOpts ? `${existingOpts} ${heapFlag}` : heapFlag;

// Increase semi-space (new-space) size to prevent V8 new-space exhaustion
// crashes at ~184 MB when --max-old-space-size=512. The semi-space default
// is ~16 MB; raising to 128 MB lets the young generation absorb allocation
// spikes without triggering repeated Mark-Compact cycles that eventually OOM.
// Without this, the process crashes at 184 MB (<< 512 MB old-space limit).
existingOpts = (env.NODE_OPTIONS || '').trim();
existingOpts = existingOpts.replace(/--max-semi-space-size=\d+/g, '').trim();
env.NODE_OPTIONS = existingOpts ? `${existingOpts} --max-semi-space-size=128` : '--max-semi-space-size=128';

// Use esbuild-register instead of tsx to eliminate heap waste from
// inline source maps, CJS polyfill duplication, and source string retention.
// Precompile plugins to shared-helpers cache if cache is missing.
const cacheDir = path.join(root, '.plugin-cache');
if (!fs.existsSync(path.join(cacheDir, 'cjs-helpers.js'))) {
  console.log('[run-tsx] Plugin cache missing, precompiling...');
  const pre = spawnSync(process.execPath, [path.join(__dirname, 'precompile-plugins.cjs')], {
    cwd: root, stdio: 'inherit',
  });
  if (pre.status !== 0) {
    console.error('[run-tsx] Precompile failed, continuing with on-the-fly compilation');
  }
}

const child = spawn(
  process.execPath,
  ['-r', mtcuteEsmHook, '-r', 'tsconfig-paths/register', '-r', esbuildRegister, ...entryArgs],
  { cwd: root, env, stdio: 'inherit' }
);

const forwardedSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const signalHandlers = {};
let signalForwarded = false;
for (const signal of forwardedSignals) {
  signalHandlers[signal] = () => {
    if (signalForwarded) {
      process.exit(1);
    }
    signalForwarded = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  };
  process.on(signal, signalHandlers[signal]);
}

child.on('exit', (code, signal) => {
  for (const sig of forwardedSignals) {
    process.removeListener(sig, signalHandlers[sig]);
  }
  if (code !== null) {
    process.exit(code);
  }
  if (signal) {
    try {
      process.kill(process.pid, signal);
      setTimeout(() => process.exit(1), 100).unref();
    } catch {
      process.exit(1);
    }
  }
});
