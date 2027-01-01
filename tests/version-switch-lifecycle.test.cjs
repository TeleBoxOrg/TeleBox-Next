'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BARREL_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchPaths.ts');
const PROCESS_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'process.ts');
const REPO_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'repo.ts');
const LAYOUT_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'layout.ts');
const PROGRESS_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchProgress.ts');
const STATE_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchState.ts');
const CONTROLLER_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchController.ts');
const CONVERT_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts');

const preloads = [
  '-r',
  require.resolve('tsconfig-paths/register', { paths: [REPO_ROOT] }),
  '-r',
  path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
];

function withTempDir(prefix, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function makeRepo(dir, deps, nodeModules = true) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: path.basename(dir), version: '1.0.0', dependencies: deps }),
  );
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'run-tsx.cjs'), "'use strict';\n");
  if (nodeModules) {
    fs.mkdirSync(path.join(dir, 'node_modules', 'some-pkg'), { recursive: true });
  }
  return dir;
}

/**
 * Run code in a child process with isolated HOME, cwd and fake git/npm/pm2 stubs
 * on PATH. Stubs record invocations into fake-bin/calls.log and exit 1.
 */
function runIsolated(tmpRoot, { code, cwd, env = {}, timeoutMs = 60_000 }) {
  const home = path.join(tmpRoot, 'home');
  const workCwd = cwd || path.join(tmpRoot, 'cwd');
  const fakeBin = path.join(tmpRoot, 'fake-bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workCwd, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  const toolLog = path.join(fakeBin, 'calls.log');
  for (const tool of ['git', 'npm', 'pm2']) {
    const bin = path.join(fakeBin, tool);
    fs.writeFileSync(bin, `#!/bin/sh\necho "${tool} $@" >> ${JSON.stringify(toolLog)}\nexit 1\n`);
    fs.chmodSync(bin, 0o755);
  }

  const resultFile = path.join(tmpRoot, `result-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const scriptFile = path.join(tmpRoot, `child-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`);
  const prelude = `
    'use strict';
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const writeResult = (value) => fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(value));
  `;
  fs.writeFileSync(scriptFile, prelude + '\n' + code + '\n');

  const childEnv = {
    ...process.env,
    HOME: home,
    XDG_CACHE_HOME: path.join(tmpRoot, 'xdg-cache'),
    TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json'),
    NODE_OPTIONS: '',
    PATH: `${fakeBin}:/usr/bin:/bin`,
    RESULT_FILE: resultFile,
  };
  for (const k of [
    'TELEBOX_TELEPROTO_ROOT',
    'TELEBOX_MTCUTE_ROOT',
    'TELEBOX_TELEPROTO_PLUGINS',
    'TELEBOX_MTCUTE_PLUGINS',
    'SWITCH_SOURCE',
    'SWITCH_TARGET',
    'SWITCH_SKIP_LOGIN',
    'SWITCH_RUN_ID',
  ]) {
    delete childEnv[k];
  }
  Object.assign(childEnv, env);

  try {
    const r = spawnSync(process.execPath, [...preloads, scriptFile], {
      cwd: workCwd,
      env: childEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const out = {
      status: r.status,
      signal: r.signal,
      stdout: r.stdout,
      stderr: r.stderr,
      error: r.error ? r.error.message : null,
      toolLog: fs.existsSync(toolLog) ? fs.readFileSync(toolLog, 'utf8') : '',
      homeFiles: fs.existsSync(home) ? fs.readdirSync(home) : [],
    };
    if (fs.existsSync(resultFile)) {
      out.json = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    }
    return out;
  } finally {
    fs.rmSync(scriptFile, { force: true });
    fs.rmSync(resultFile, { force: true });
  }
}

function readProcPpid(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  // pid (comm) state ppid ... — comm can contain spaces/parens
  const closeParen = stat.lastIndexOf(')');
  return Number(stat.slice(closeParen + 2).trim().split(/\s+/)[1]);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** PM2 lib/TreeKill.js replica: collect via ps ppid map, kill bottom-up. */
function treeKillReplica(rootPid, signal) {
  const ps = spawnSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const childrenMap = {};
  for (const line of String(ps.stdout || '').trim().split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const cpid = parseInt(parts[0], 10);
    const ppid = parseInt(parts[1], 10);
    if (Number.isNaN(cpid) || Number.isNaN(ppid)) continue;
    if (!childrenMap[ppid]) childrenMap[ppid] = [];
    childrenMap[ppid].push(cpid);
  }
  const descendants = [];
  function collect(parentPid) {
    for (const kid of childrenMap[parentPid] || []) {
      collect(kid);
      descendants.push(kid);
    }
  }
  collect(rootPid);
  const allPids = descendants.concat(rootPid);
  for (const dpid of allPids) {
    try {
      process.kill(dpid, signal);
    } catch {
      /* ESRCH ok */
    }
  }
  return allPids;
}

// ---------------------------------------------------------------------------
// 1. resolvePluginIndexPath missing index -> null, never invokes git
// ---------------------------------------------------------------------------

test('resolvePluginIndexPath returns null without git clone when plugin index missing', () => {
  withTempDir('tb-life-plugin-idx-', (tmp) => {
    const workDir = makeRepo(path.join(tmp, 'work', 'telebox-next'), { '@mtcute/core': '1.0.0' });
    const out = runIsolated(tmp, {
      cwd: workDir,
      code: `
        const repoMod = require(${JSON.stringify(REPO_TS)});
        let err = null;
        let value;
        try { value = repoMod.resolvePluginIndexPath('teleproto'); }
        catch (e) { err = e.message; }
        writeResult({ value, err });
      `,
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.json.err, null, 'missing index must not throw');
    assert.equal(out.json.value, null, 'missing index must return null');
    assert.equal(out.toolLog, '', 'git/npm must never be invoked');
  });
});

// ---------------------------------------------------------------------------
// 2. Pure ensureNestedLayout({ prepareMissing: false }) — no git/npm, fast
// ---------------------------------------------------------------------------

test('ensureNestedLayout({prepareMissing:false}) never clones missing peer and completes fast', () => {
  withTempDir('tb-life-layout-pure-', (tmp) => {
    // Nested layout: home contains legacy nested telebox-teleproto subdir (not a flat dir name), mtcute peer missing.
    const homeDir = path.join(tmp, 'runtime-home');
    makeRepo(path.join(homeDir, 'telebox-teleproto'), { teleproto: '^1.0.0' });
    const out = runIsolated(tmp, {
      cwd: path.join(homeDir, 'telebox-teleproto'),
      code: `
        const layoutMod = require(${JSON.stringify(LAYOUT_TS)});
        const t0 = Date.now();
        const layout = layoutMod.ensureNestedLayout({ prepareMissing: false });
        const elapsedMs = Date.now() - t0;
        writeResult({ layout, elapsedMs, destStillMissing: !fs.existsSync(path.join(layout.home, 'telebox-next', 'package.json')) });
      `,
    });
    assert.equal(out.status, 0, out.stderr);
    assert.ok(out.json.elapsedMs < 5000, `ensureNestedLayout took ${out.json.elapsedMs}ms`);
    assert.equal(out.json.destStillMissing, true, 'must not create/clone missing peer directory');
    assert.equal(out.toolLog, '', 'must never invoke git/npm');
  });
});

// ---------------------------------------------------------------------------
// 3. prepareEdition reuses cached / layout.roots existing peer path without clone
// ---------------------------------------------------------------------------

test('prepareEdition uses cached custom peer path instead of cloning a duplicate', () => {
  withTempDir('tb-life-prepare-cache-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    const runtimeHome = path.join(tmp, 'runtime-home');
    fs.mkdirSync(runtimeHome, { recursive: true });
    // Runnable teleproto checkout in a completely custom location (not flat/nested canonical names)
    const customTele = makeRepo(path.join(tmp, 'elsewhere', 'custom-classic-repo'), { teleproto: '^1.0.0' });
    const customMtcute = makeRepo(path.join(tmp, 'elsewhere', 'custom-next-repo'), { '@mtcute/core': '1.0.0' });
    const switchHome = path.join(homeDir, '.telebox-switch');
    fs.mkdirSync(switchHome, { recursive: true });
    fs.writeFileSync(
      path.join(switchHome, 'paths.json'),
      JSON.stringify({
        runtimeHome,
        teleproto: customTele,
        mtcute: customMtcute,
      }),
    );

    const out = runIsolated(tmp, {
      cwd: customTele,
      code: `
        const repoMod = require(${JSON.stringify(REPO_TS)});
        let result = null;
        let err = null;
        try { result = repoMod.prepareEdition('teleproto'); } catch (e) { err = e.message; }
        writeResult({ result, err });
      `,
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.json.err, null, 'must not attempt clone for cached peer');
    assert.equal(out.json.result, customTele, 'must return existing custom cached repo');
    assert.equal(out.toolLog, '', 'no git clone or npm invoked');
    assert.ok(!fs.existsSync(path.join(runtimeHome, 'telebox')), 'did not create duplicate telebox dir');
  });
});

// ---------------------------------------------------------------------------
// 4. Controller pure helpers: null-safe plugin plan + isTargetReady predicate
// ---------------------------------------------------------------------------

test('controller plugin plan tolerates null indexes and isTargetReady enforces marker contract', () => {
  withTempDir('tb-life-ctrl-helpers-', (tmp) => {
    const repoRoot = makeRepo(path.join(tmp, 'work', 'telebox-next'), { '@mtcute/core': '1.0.0' });
    const out = runIsolated(tmp, {
      cwd: repoRoot,
      code: `
        const mod = require(${JSON.stringify(CONTROLLER_TS)});
        if (typeof mod.resolvePluginPlan !== 'function' || typeof mod.isTargetReady !== 'function') {
          throw new Error('controller must export pure resolvePluginPlan and isTargetReady');
        }
        const nullPlan = mod.resolvePluginPlan({
          sourceInstalled: ['foo.ts', 'bar.ts'],
          sourceIndex: null,
          targetIndex: null,
          targetAvailable: ['foo'],
          targetIdxPath: null,
        });
        const nonCloneRepoPlan = mod.resolvePluginPlan({
          sourceInstalled: ['foo.ts', 'bar.ts'],
          sourceIndex: { foo: { url: 'u1' } },
          targetIndex: { foo: { url: 'u2' } },
          targetIdxPath: null,
          targetAvailable: [],
        });
        const oneNullPlan = mod.resolvePluginPlan({
          sourceInstalled: ['foo.ts', 'baz.ts', 'kitt.ts'],
          sourceIndex: { foo: { url: 'u1' }, baz: { url: 'u3' }, kitt: { url: 'uk' } },
          targetIndex: { foo: { url: 't1' } },
          targetAvailable: [],
          targetIdxPath: '/x/y/plugins.json',
        });
        const now = Date.now();
        const notBeforeMs = now - 2000;
        const opts = {
          version: 'mtcute',
          runId: 'run-123',
          notBeforeMs,
          isPidAlive: (pid) => pid === process.pid,
        };
        const marker = { version: 'mtcute', runId: 'run-123', pid: process.pid, writtenAt: now };
        const readyCases = {
          valid: mod.isTargetReady(marker, opts),
          wrongVersion: mod.isTargetReady({ ...marker, version: 'teleproto' }, opts),
          wrongRunId: mod.isTargetReady({ ...marker, runId: 'old-run' }, opts),
          nullRunId: mod.isTargetReady({ ...marker, runId: null }, opts),
          staleWrittenAt: mod.isTargetReady({ ...marker, writtenAt: notBeforeMs - 5000 }, opts),
          deadPid: mod.isTargetReady(marker, { ...opts, isPidAlive: () => false }),
          pm2Offline: mod.isTargetReady(marker, { ...opts, pm2Online: false }),
          nullMarker: mod.isTargetReady(null, opts),
          defaultPidCheckAlive: (() => {
            const { isPidAlive: _omit, ...rest } = opts;
            return mod.isTargetReady(marker, rest);
          })(),
        };
        const restartCases = {
          allFalseOnline: mod.shouldRestartSource({ sourceStopped: false, sourceStopAttempted: false, sourcePm2Online: true }),
          offlineOnly: mod.shouldRestartSource({ sourceStopped: false, sourceStopAttempted: false, sourcePm2Online: false }),
          stoppedOffline: mod.shouldRestartSource({ sourceStopped: true, sourceStopAttempted: true, sourcePm2Online: false }),
          attemptedOnly: mod.shouldRestartSource({ sourceStopped: false, sourceStopAttempted: true, sourcePm2Online: true }),
          stoppedOnly: mod.shouldRestartSource({ sourceStopped: true, sourceStopAttempted: false, sourcePm2Online: true }),
        };
        writeResult({ nullPlan, nonCloneRepoPlan, oneNullPlan, readyCases, restartCases });
      `,
    });
    assert.equal(out.status, 0, `child failed:\nstdout=${out.stdout}\nstderr=${out.stderr}`);
    assert.deepEqual(out.json.nullPlan.install, []);
    assert.deepEqual(out.json.nullPlan.unavailable, []);
    assert.deepEqual(out.json.nullPlan, { install: [], unavailable: [] });
    assert.deepEqual(out.json.nonCloneRepoPlan.install.map((m) => m.name), ['foo']);
    assert.deepEqual(out.json.nonCloneRepoPlan.unavailable, ['bar']);
    assert.deepEqual(out.json.oneNullPlan.install.map((m) => m.name), ['foo']);
    assert.deepEqual(out.json.oneNullPlan.unavailable, ['baz'], 'kitt is system-provided, never archived');

    assert.deepEqual(out.json.readyCases, {
      valid: true,
      wrongVersion: false,
      wrongRunId: false,
      nullRunId: false,
      staleWrittenAt: false,
      deadPid: false,
      pm2Offline: false,
      nullMarker: false,
      defaultPidCheckAlive: true,
    });
    assert.deepEqual(out.json.restartCases, {
      allFalseOnline: false,
      offlineOnly: true,
      stoppedOffline: true,
      attemptedOnly: true,
      stoppedOnly: true,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. spawnTsxDetached double-fork: real pid file, escapes PM2 tree-kill
// ---------------------------------------------------------------------------

test('spawnTsxDetached writes real child pid, escapes setsid double-fork & survives PM2 TreeKill SIGINT', async () => {
  await withTempDirAsync('tb-life-detach-', async (tmp) => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
      path.join(repo, 'scripts', 'esbuild-register.cjs'),
    );
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }));

    const workerScript = path.join(repo, 'scripts', 'worker.cjs');
    const infoFile = path.join(tmp, 'worker-info.json');
    const hbFile = path.join(tmp, 'worker-hb');
    fs.writeFileSync(
      workerScript,
      [
        "'use strict';",
        "const fs = require('node:fs');",
        `const infoFile = ${JSON.stringify(infoFile)};`,
        `const hbFile = ${JSON.stringify(hbFile)};`,
        'const writeInfo = () => fs.writeFileSync(infoFile, JSON.stringify({ pid: process.pid, ppid: process.ppid }));',
        'writeInfo();',
        'setInterval(() => { fs.writeFileSync(hbFile, String(Date.now())); }, 100);',
      ].join('\n'),
    );

    const pidFile = path.join(tmp, 'controller.pid');
    const parentInfo = path.join(tmp, 'parent.json');
    const parentScript = path.join(tmp, 'parent.cjs');
    fs.writeFileSync(
      parentScript,
      [
        "'use strict';",
        "const fs = require('node:fs');",
        `const { spawnTsxDetached } = require(${JSON.stringify(PROCESS_TS)});`,
        `const child = spawnTsxDetached(${JSON.stringify(repo)}, ${JSON.stringify(workerScript)}, {`,
        '  stdio: "ignore",',
        `  env: { ...process.env, SWITCH_CONTROLLER_PID_FILE: ${JSON.stringify(pidFile)} },`,
        '});',
        `fs.writeFileSync(${JSON.stringify(parentInfo)}, JSON.stringify({ bootstrapPid: child.pid }));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const parent = spawn(process.execPath, [...preloads, parentScript], {
      cwd: repo,
      env: { ...process.env, NODE_OPTIONS: '', TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json') },
      detached: true,
      stdio: 'ignore',
    });

    const toKill = new Set();
    if (parent.pid) toKill.add(parent.pid);

    try {
      // Wait for pid file + worker info file
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline && (!fs.existsSync(pidFile) || !fs.existsSync(infoFile))) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(fs.existsSync(pidFile), `pid file must be written; parent stderr / files: ${fs.readdirSync(tmp).join(',')}`);
      assert.ok(fs.existsSync(infoFile), 'worker info file must be written');

      const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(workerPid) && workerPid > 0, `pid file must contain numeric pid, got ${workerPid}`);
      toKill.add(workerPid);

      const parentData = JSON.parse(fs.readFileSync(parentInfo, 'utf8'));
      assert.notEqual(workerPid, parent.pid, 'worker pid must differ from parent spawner pid');
      assert.notEqual(workerPid, parentData.bootstrapPid, 'pid file must not hold immediately-exited bootstrap pid');

      // Wait for bootstrap to exit so worker is reparented (PPID != spawner pid).
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(isPidAlive(workerPid), 'real worker must still be alive after bootstrap exit');
      const currentPpid = readProcPpid(workerPid);
      assert.notEqual(currentPpid, parent.pid, `worker PPID (${currentPpid}) must not be spawner pid (${parent.pid})`);

      // Kill spawner's whole descendant tree bottom-up with SIGINT (PM2 TreeKill replica).
      treeKillReplica(parent.pid, 'SIGINT');
      await new Promise((r) => setTimeout(r, 400));

      assert.ok(isPidAlive(workerPid), 'worker must survive PM2 TreeKill SIGINT of spawner tree');

      // And keep making progress (heartbeat file advances).
      const hb1 = Number(fs.readFileSync(hbFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 350));
      const hb2 = Number(fs.readFileSync(hbFile, 'utf8'));
      assert.ok(hb2 > hb1, 'worker heartbeat continues after tree kill');
    } finally {
      for (const pid of toKill) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
      // Also kill detached process groups if any
      for (const pid of toKill) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. buildDirectNodeArgs preload order + spawnTsxSync SIGKILL timeout, no survivor
// ---------------------------------------------------------------------------

test('buildDirectNodeArgs places mtcute-esm-resolve before tsconfig-paths and esbuild-register', () => {
  const { buildDirectNodeArgs } = require('../src/utils/versionSwitch/process.ts');
  const args = buildDirectNodeArgs(REPO_ROOT, path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts'));
  const str = args.join('\n');
  const idxMtcute = args.findIndex((a) => a.includes('mtcute-esm-resolve.cjs'));
  const idxTsconfig = args.findIndex((a) => a.includes('tsconfig-paths'));
  const idxEsbuild = args.findIndex((a) => a.includes('esbuild-register.cjs'));
  assert.ok(idxMtcute > 0 && args[idxMtcute - 1] === '-r', `mtcute-esm-resolve missing -r: ${str}`);
  assert.ok(idxTsconfig > idxMtcute, `tsconfig-paths must come AFTER mtcute-esm-resolve: ${args.join(' ')}`);
  assert.ok(idxEsbuild > idxTsconfig, `esbuild-register must come AFTER tsconfig-paths: ${args.join(' ')}`);
  assert.equal(args[args.length - 1], path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts'));
});

test('spawnTsxSync SIGKILLs timed-out direct child without leaving survivor', () => {
  withTempDir('tb-life-sync-timeout-', (tmp) => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
      path.join(repo, 'scripts', 'esbuild-register.cjs'),
    );
    const script = path.join(repo, 'scripts', 'hang.cjs');
    const pidOut = path.join(tmp, 'hang.pid');
    fs.writeFileSync(
      script,
      [
        "require('node:fs').writeFileSync(" + JSON.stringify(pidOut) + ", String(process.pid));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const t0 = Date.now();
    const res = require('../src/utils/versionSwitch/process.ts').spawnTsxSync(repo, script, {
      stdio: 'pipe',
      timeout: 1500,
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `spawnTsxSync timeout took ${elapsed}ms (expected <5s)`);
    assert.ok(
      res.error || res.signal === 'SIGKILL' || res.status !== 0,
      `expected timeout failure result, got status=${res.status} signal=${res.signal}`,
    );
    assert.ok(fs.existsSync(pidOut), 'child must have written its pid before timeout');
    const childPid = Number(fs.readFileSync(pidOut, 'utf8'));
    assert.equal(isPidAlive(childPid), false, `converter pid ${childPid} must be dead after timeout`);
  });
});

// ---------------------------------------------------------------------------
// 7. Lock liveness, stale snapshot window & reporter heartbeat
// ---------------------------------------------------------------------------

test('isSwitchInProgress handles dead-pid locks, 60s snapshot freshness and custom lock pid', () => {
  withTempDir('tb-life-lock-', (tmp) => {
    const progressMod = require('../src/utils/versionSwitchProgress.ts');
    const home = path.join(tmp, 'sw-home');
    fs.mkdirSync(home, { recursive: true });

    // Spawn a short-lived child to obtain a definitely-free (dead) PID.
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(deadChild.status, 0);
    // PID of a reaped process: find one from /proc that does not exist.
    let deadPid = 99999999;
    for (let p = 200000; p < 210000; p++) {
      if (!fs.existsSync(`/proc/${p}`)) { deadPid = p; break; }
    }
    void deadChild;

    // Dead lock pid with mtime backdated 60s -> unlinked + false
    const lockFile = path.join(home, 'in-progress.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ source: 'mtcute', target: 'teleproto', pid: deadPid }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);
    assert.equal(progressMod.isSwitchInProgress(home), false, 'dead lock older than 30s must be ignored');
    assert.equal(fs.existsSync(lockFile), false, 'dead lock older than 30s must be unlinked');

    // Dead lock pid but younger than 30s -> still in grace window
    fs.writeFileSync(lockFile, JSON.stringify({ source: 'mtcute', target: 'teleproto', pid: deadPid }));
    assert.equal(progressMod.isSwitchInProgress(home), true, 'fresh lock (<30s) counts during startup grace window');
    fs.unlinkSync(lockFile);

    // Live external pid lock (parent pid != process.pid)
    progressMod.markSwitchInProgress({ source: 'mtcute', target: 'teleproto', pid: process.ppid }, home);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.ppid);
    assert.equal(progressMod.isSwitchInProgress(home), true, 'live external pid lock is active');
    fs.unlinkSync(lockFile);

    // Stale non-done snapshot (5 min old), no lock -> false; fresh snapshot -> true
    const snap = {
      source: 'mtcute',
      target: 'teleproto',
      steps: [],
      text: 'running',
      updatedAt: Date.now() - 5 * 60 * 1000,
    };
    fs.writeFileSync(path.join(home, 'progress.json'), JSON.stringify(snap));
    assert.equal(progressMod.isSwitchInProgress(home), false, '5min-old running snapshot must NOT count as active');
    snap.updatedAt = Date.now() - 10_000;
    fs.writeFileSync(path.join(home, 'progress.json'), JSON.stringify(snap));
    assert.equal(progressMod.isSwitchInProgress(home), true, '10s-old running snapshot still active');
  });
});

test('SwitchProgressReporter refreshes updatedAt via 10s unref heartbeat and stops after done/fail/close', async () => {
  await withTempDirAsync('tb-life-heartbeat-', async (tmp) => {
    const scriptFile = path.join(tmp, 'hb.cjs');
    fs.writeFileSync(
      scriptFile,
      [
        "'use strict';",
        `const { SwitchProgressReporter, progressFile } = require(${JSON.stringify(PROGRESS_TS)});`,
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        '(async () => {',
        '  const reporter = new SwitchProgressReporter("mtcute", "teleproto");',
        '  await reporter.init();',
        '  const f = progressFile();',
        '  const lockPath = path.join(path.dirname(f), "in-progress.lock");',
        '  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));',
        '  const past = new Date(Date.now() - 20000);',
        '  fs.utimesSync(lockPath, past, past);',
        '  const first = JSON.parse(fs.readFileSync(f, "utf8")).updatedAt;',
        '  await new Promise((r) => setTimeout(r, 10500));',
        '  const lockMtime = fs.statSync(lockPath).mtimeMs;',
        '  const second = JSON.parse(fs.readFileSync(f, "utf8")).updatedAt;',
        '  await reporter.done("ok");',
        '  const afterDone = JSON.parse(fs.readFileSync(f, "utf8"));',
        '  await new Promise((r) => setTimeout(r, 200));',
        '  fs.writeFileSync(process.env.OUT_JSON, JSON.stringify({ first, second, lockAgeMs: Date.now() - lockMtime, done: afterDone.done, afterDoneUpdatedAt: afterDone.updatedAt }));',
        '  process.exit(0);',
        '})().catch((e) => { console.error(e); process.exit(1); });',
      ].join('\n'),
    );
    const outJson = path.join(tmp, 'hb-out.json');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    const r = spawnSync(process.execPath, [...preloads, scriptFile], {
      cwd: tmp,
      env: { ...process.env, HOME: home, OUT_JSON: outJson, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 25_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(r.status, 0, `heartbeat child failed: ${r.stderr}`);
    const data = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.ok(data.second - data.first >= 9_500, `heartbeat must refresh updatedAt within ~10s (delta=${data.second - data.first})`);
    assert.ok(data.lockAgeMs < 5000, `heartbeat must touch lock mtime so long switches keep lock (lockAgeMs=${data.lockAgeMs})`);
    assert.equal(data.done, true);
  });
});

test('SwitchProgressReporter.fail truncates 9000-char error so snapshot.text stays <3500 chars', () => {
  withTempDir('tb-life-fail-len-', (tmp) => {
    const out = runIsolated(tmp, {
      code: `
        (async () => {
          const { SwitchProgressReporter, readProgressSnapshot, switchInProgressLock } = require(${JSON.stringify(PROGRESS_TS)});
          const home = path.join(process.env.HOME, '.telebox-switch');
          const reporter = new SwitchProgressReporter('mtcute', 'teleproto');
          await reporter.init();
          await reporter.set('convert', 'running');
          const huge = 'E'.repeat(9000) + ' tail-marker';
          await reporter.fail(huge);
          const snap = readProgressSnapshot(home);
          writeResult({ length: snap.text.length, text: snap.text, failed: snap.failed, done: snap.done, hasLock: fs.existsSync(switchInProgressLock(home)) });
        })().catch((e) => { console.error(e); process.exit(1); });
      `,
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.json.failed, true);
    assert.equal(out.json.done, true);
    assert.equal(out.json.hasLock, false, 'fail clears switch lock');
    assert.ok(out.json.length < 3500, `snapshot.text length must be <3500, got ${out.json.length}`);
    assert.ok(out.json.text.includes('❌ 切换失败') && out.json.text.includes('错误：'), 'failure header and reason footer preserved');
    assert.ok(out.json.text.includes('…'), 'long reason is marked truncated');
    assert.ok(!out.json.text.includes('tail-marker'), '9000-char tail dropped');
  });
});

test('runtime ready marker write/read/clear round-trip with runId default from env', () => {
  withTempDir('tb-life-marker-', (tmp) => {
    const progressMod = require('../src/utils/versionSwitchProgress.ts');
    const home = path.join(tmp, 'sw');
    assert.equal(progressMod.readRuntimeReadyMarker(home), null);
    const savedEnv = process.env.SWITCH_RUN_ID;
    try {
      process.env.SWITCH_RUN_ID = 'env-run-1';
      progressMod.writeRuntimeReadyMarker({ version: 'mtcute', home });
    } finally {
      if (savedEnv === undefined) delete process.env.SWITCH_RUN_ID;
      else process.env.SWITCH_RUN_ID = savedEnv;
    }
    const marker = progressMod.readRuntimeReadyMarker(home);
    assert.equal(marker.version, 'mtcute');
    assert.equal(marker.runId, 'env-run-1');
    assert.equal(marker.pid, process.pid);
    assert.ok(typeof marker.writtenAt === 'number' && marker.writtenAt > 0);
    progressMod.clearRuntimeReadyMarker(home);
    assert.equal(progressMod.readRuntimeReadyMarker(home), null);
  });
});

// ---------------------------------------------------------------------------
// 8. formatSwitchNotificationText & failureReason validator
// ---------------------------------------------------------------------------

test('formatSwitchNotificationText formats success/failure and SwitchNotification validates failureReason', () => {
  withTempDir('tb-life-notif-', (tmp) => {
    const progressMod = require('../src/utils/versionSwitchProgress.ts');
    const stateMod = require('../src/utils/versionSwitchState.ts');

    const normal = progressMod.formatSwitchNotificationText(
      { chatId: 1, msgId: 2, target: 'mtcute', summary: '已同步 5 个插件' },
      'mtcute',
    );
    assert.ok(normal.includes('🎉 切换完成'));
    assert.ok(normal.includes('现在运行：🟧 TeleBox-Next'));
    assert.ok(normal.includes('已同步 5 个插件'));
    assert.ok(normal.includes('再切回去：发 .switch go（会切到 TeleBox）。'));

    const fail = progressMod.formatSwitchNotificationText(
      { chatId: 1, msgId: 2, target: 'teleproto', failureReason: 'pm2 start boom' },
      'teleproto',
    );
    assert.ok(fail.startsWith('❌ 切换失败，已回到 TeleBox'));
    assert.ok(fail.includes('原因：pm2 start boom'));
    assert.ok(fail.includes('已自动恢复原版本，可重新发 .switch go 重试。'));

    const longFail = progressMod.formatSwitchNotificationText(
      { chatId: 1, msgId: 2, target: 'mtcute', failureReason: 'x'.repeat(5000) },
      'mtcute',
    );
    assert.ok(longFail.length < 3000, `long failure text must be truncated (<3000 chars), got ${longFail.length}`);
    assert.ok(!longFail.includes('x'.repeat(1501)));

    // Validator round-trip & rejection
    const home = path.join(tmp, 'state');
    const st = stateMod.createDefaultSwitchState();
    st.pendingNotification = {
      chatId: 123,
      msgId: 456,
      target: 'teleproto',
      failureReason: '目标未就绪',
    };
    stateMod.saveSwitchState(st, home);
    assert.equal(stateMod.loadSwitchState(home).pendingNotification.failureReason, '目标未就绪');

    st.pendingNotification.failureReason = 123;
    assert.throws(() => stateMod.saveSwitchState(st, home), /Refusing to write invalid switch state/);
  });
});

// ---------------------------------------------------------------------------
// 9. canPromptInteractiveLogin gate
// ---------------------------------------------------------------------------

test('canPromptInteractiveLogin requires TTY and no TELEBOX_NON_INTERACTIVE=1', () => {
  const { canPromptInteractiveLogin } = require('../src/utils/versionSwitchProgress.ts');
  assert.equal(typeof canPromptInteractiveLogin, 'function');
  assert.equal(canPromptInteractiveLogin(true, {}), true);
  assert.equal(canPromptInteractiveLogin(false, {}), false);
  assert.equal(canPromptInteractiveLogin(undefined, {}), false);
  assert.equal(canPromptInteractiveLogin(true, { TELEBOX_NON_INTERACTIVE: '1' }), false);
  assert.equal(canPromptInteractiveLogin(false, { TELEBOX_NON_INTERACTIVE: '1' }), false);
});

// ---------------------------------------------------------------------------
// 10. Static safety checks on index.ts & controller
// ---------------------------------------------------------------------------

test('index.ts catches startup rejection and controller never moves dirs or git-clones plugin repos', () => {
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.ts'), 'utf8');
  assert.match(indexSrc, /run\(\)\.catch\(/, 'index.ts must catch run() rejection and exit non-zero');

  const ctrlSrc = fs.readFileSync(CONTROLLER_TS, 'utf8');
  assert.equal(/\bcompletePendingNest\s*\(/.test(ctrlSrc), false, 'controller must never call completePendingNest(');
  assert.equal(/\bconvertNestedToFlat\s*\(/.test(ctrlSrc), false, 'controller must never call convertNestedToFlat(');
  assert.equal(/git\s+clone|\["clone"/.test(ctrlSrc), false, 'controller must never git clone');

  // Module import must NOT execute main(): verify in an isolated child with fake pm2.
  withTempDir('tb-life-ctrl-import-', (tmp) => {
    const out = runIsolated(tmp, {
      code: `
        const mod = require(${JSON.stringify(CONTROLLER_TS)});
        writeResult({ exportedKeys: Object.keys(mod), stillAliveAfterImport: true });
      `,
    });
    assert.equal(out.status, 0, `importing controller must not run main() or exit process:\n${out.stdout}\n${out.stderr}`);
    assert.equal(out.json.stillAliveAfterImport, true);
    assert.equal(out.toolLog, '', 'importing controller must not spawn pm2/git/npm');
  });
});

// ---------------------------------------------------------------------------
// Session convert snapshotSqliteDb: consistent WAL snapshot via node:sqlite backup
// ---------------------------------------------------------------------------

test('snapshotSqliteDb snapshots live WAL-mode SQLite DB consistently (isolated child)', () => {
  withTempDir('tb-life-sqlite-', (tmp) => {
    const out = runIsolated(tmp, {
      code: `
        (async () => {
          const os = require('node:os');
          const sqlite = require('node:sqlite');
          const mod = require(${JSON.stringify(CONVERT_TS)});
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sqlite-src-'));
          try {
            const src = path.join(workDir, 'session.db');
            const dst = path.join(workDir, 'snap.db');
            const db = new sqlite.DatabaseSync(src);
            db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(k TEXT); INSERT INTO t VALUES (\\'live-row-1\\');');
            db.exec("INSERT INTO t VALUES ('live-row-2');"); // stays in uncheckpointed WAL

            await mod.snapshotSqliteDb(src, dst);
            const snap = new sqlite.DatabaseSync(dst, { readOnly: true });
            const rows = snap.prepare('SELECT k FROM t ORDER BY rowid').all().map((r) => r.k);
            const integrity = snap.prepare('PRAGMA integrity_check').all();
            snap.close();
            db.close();
            writeResult({ rows, integrity });
          } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
          }
        })().catch((e) => { console.error(e); process.exit(1); });
      `,
      timeoutMs: 60_000,
    });
    assert.equal(out.status, 0, `snapshot child failed:\n${out.stdout}\n${out.stderr}`);
    assert.deepEqual(out.json.rows, ['live-row-1', 'live-row-2']);
    assert.deepEqual(out.json.integrity, [{ integrity_check: 'ok' }]);
    assert.equal(fs.existsSync(path.join(tmp, 'home', '.telebox-switch', 'paths.json')), false,
      'importing session convert must not write real/default paths.json');
  });
});

async function withTempDirAsync(prefix, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
