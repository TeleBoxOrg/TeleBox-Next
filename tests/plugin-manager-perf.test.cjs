'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const TMP_BASE = process.env.TMPDIR || os.tmpdir();
const mtcuteHook = path.join(REPO_ROOT, 'scripts', 'mtcute-esm-resolve.cjs');
const esbuildRegister = path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs');
const tsconfigPathsRegister = require.resolve('tsconfig-paths/register', { paths: [REPO_ROOT] });

function makeTempCwd(t) {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_BASE, 'pm-perf-'));
  fs.mkdirSync(path.join(tmpDir, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        baseUrl: '.',
        paths: {
          '@utils/*': [path.join(REPO_ROOT, 'src/utils/*')],
          '*': [path.join(REPO_ROOT, '*')],
        },
      },
    }, null, 2)
  );
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return tmpDir;
}

function runChild(cwd, script) {
  const res = spawnSync(
    process.execPath,
    ['-r', mtcuteHook, '-r', tsconfigPathsRegister, '-r', esbuildRegister, '-e', script],
    {
      cwd,
      env: { ...process.env, TMPDIR: TMP_BASE, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 90000,
    }
  );
  assert.equal(
    res.status,
    0,
    `child exited with status ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  return res;
}

const GENERATION_CONTEXT_ABS = JSON.stringify(path.join(REPO_ROOT, 'src/utils/generationContext.ts'));
const PLUGIN_MANAGER_ABS = JSON.stringify(path.join(REPO_ROOT, 'src/utils/pluginManager.ts'));
const ERRORS_ABS = JSON.stringify(path.join(REPO_ROOT, 'src/utils/errors.ts'));

function makeMockClientSnippet() {
  return `
    const makeSlot = () => ({
      fns: new Set(),
      add(f) { this.fns.add(f); },
      remove(f) { this.fns.delete(f); },
      delete(f) { this.fns.delete(f); },
    });
    const client = {
      onUpdate: makeSlot(),
      onRawUpdate: makeSlot(),
      onError: { add() {}, remove() {} },
      addEventHandler() {},
      removeEventHandler() {},
    };
  `;
}

test('dispatcher unbinds from client on runtime unload (no listener leak)', (t) => {
  const tmpDir = makeTempCwd(t);
  runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const { GenerationContext } = require(${GENERATION_CONTEXT_ABS});
    const { loadPluginsForRuntime, unloadPluginsForRuntime } = require(${PLUGIN_MANAGER_ABS});
    ${makeMockClientSnippet()}

    (async () => {
      for (let gen = 1; gen <= 3; gen++) {
        const context = new GenerationContext(gen);
        const rt = { generation: gen, signal: context.signal, context, client, dispatcher: null };
        await loadPluginsForRuntime(rt);
        const boundCount = client.onUpdate.fns.size + client.onRawUpdate.fns.size;
        assert.ok(boundCount > 0, 'dispatcher should be bound to client after load (gen ' + gen + ')');
        assert.equal(client.onUpdate.fns.size, 1, 'one onUpdate listener per generation');
        assert.equal(client.onRawUpdate.fns.size, 1, 'one onRawUpdate listener per generation');
        await unloadPluginsForRuntime(rt);
        const drain = await context.dispose(10000);
        assert.equal(drain.errors.length, 0, 'no disposable errors during dispose');
        const left = client.onUpdate.fns.size + client.onRawUpdate.fns.size;
        assert.equal(left, 0, 'client listeners leaked after gen ' + gen + ': ' + left);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  `);
});

test('plugin reload preserves shared src/utils modules in require.cache', (t) => {
  const tmpDir = makeTempCwd(t);
  // A shared util inside <cwd>/src/utils (inside PROJECT_ROOT) — baseline
  // shouldPurgeCache purges this via plugin child graph traversal.
  const sharedUtilPath = path.join(tmpDir, 'src', 'utils', 'fixtureShared.ts');
  fs.mkdirSync(path.dirname(sharedUtilPath), { recursive: true });
  fs.writeFileSync(
    sharedUtilPath,
    `export const state = { count: 0 };
export function bump(): number { state.count += 1; return state.count; }
`
  );
  fs.writeFileSync(
    path.join(tmpDir, 'plugins', 'p1.ts'),
    `import { getErrorMessage } from "@utils/errors";
import { state, bump } from "../src/utils/fixtureShared";
export default {
  name: 'p1',
  description: 'x',
  cmdHandlers: { p1: async () => { bump(); return getErrorMessage(state.count); } },
};
`
  );
  runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const { GenerationContext } = require(${GENERATION_CONTEXT_ABS});
    const { loadPluginsForRuntime, unloadPluginsForRuntime, listCommands, getPluginEntry } = require(${PLUGIN_MANAGER_ABS});
    ${makeMockClientSnippet()}

    const errorsExports = require(${ERRORS_ABS});
    const errorsResolved = require.resolve(${ERRORS_ABS});
    const sharedPath = ${JSON.stringify(sharedUtilPath)};
    const sharedExports = require(sharedPath);

    (async () => {
      for (let gen = 1; gen <= 3; gen++) {
        const context = new GenerationContext(gen);
        const rt = { generation: gen, signal: context.signal, context, client, dispatcher: null };
        await loadPluginsForRuntime(rt);
        assert.ok(listCommands().includes('p1'), 'p1 registered in gen ' + gen);
        assert.ok(getPluginEntry('p1'), 'getPluginEntry finds p1');
        assert.ok(require.cache[errorsResolved], 'errors.ts still cached after load gen ' + gen);
        assert.equal(require.cache[sharedPath].exports, sharedExports, 'fixtureShared cached after load gen ' + gen);
        await unloadPluginsForRuntime(rt);
        const drain = await context.dispose(10000);
        assert.equal(drain.errors.length, 0);
        assert.ok(require.cache[sharedPath], 'src/utils/fixtureShared.ts must stay in require.cache after unload (gen ' + gen + ')');
        assert.equal(require.cache[sharedPath].exports, sharedExports, 'fixtureShared exports reference preserved (gen ' + gen + ')');
        assert.equal(require.cache[errorsResolved] && require.cache[errorsResolved].exports, errorsExports, 'errors.ts exports preserved (gen ' + gen + ')');
        assert.deepEqual(listCommands(), [], 'listCommands empty after unload gen ' + gen);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  `);
});

test('shouldPurgeCache only purges plugin subtrees', (t) => {
  const tmpDir = makeTempCwd(t);
  runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { shouldPurgeCache } = require(${PLUGIN_MANAGER_ABS});
    const cwd = process.cwd();
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/utils/pluginManager.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/utils/panel/settingsRegistry.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/utils/tpm/remoteIndex.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/utils/pluginBase.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'plugins/foo.ts')), true);
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/plugin/help.ts')), true);
    assert.equal(shouldPurgeCache(path.join(cwd, 'plugins-sibling/x.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'src/pluginfoo/x.ts')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'plugins/foo.txt')), false);
    assert.equal(shouldPurgeCache(path.join(cwd, 'plugins/node_modules/dep/index.js')), false);
  `);
});

test('parseCommandText semantics and bounded alias lookups + pluginManager integration', (t) => {
  const tmpDir = makeTempCwd(t);
  runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { parseCommandText } = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/commandParse.ts'))});
    const pm = require(${PLUGIN_MANAGER_ABS});

    class SpyMap extends Map {
      constructor(entries) { super(entries); this.getCalls = 0; }
      get(k) { this.getCalls++; return super.get(k); }
    }

    const aliases = new Map([
      ['g', 'go'],
      ['g a', 'go a'],
      ['g a b', 'go a b'],
      ['long alias name here', 'x'],
    ]);
    const prefixes = ['.', '/'];

    // 1/2/3-word aliases, longest match wins
    assert.equal(parseCommandText('.g', prefixes, () => aliases), 'g');
    assert.equal(parseCommandText('.g a', prefixes, () => aliases), 'g a');
    assert.equal(parseCommandText('.g a b', prefixes, () => aliases), 'g a b');
    assert.equal(parseCommandText('.g a b extra', prefixes, () => aliases), 'g a b');
    assert.equal(parseCommandText('.long alias name here', prefixes, () => aliases), 'long alias name here');
    // unaliased simple command falls back to first word
    assert.equal(parseCommandText('.foo bar baz', prefixes, () => aliases), 'foo');
    assert.equal(parseCommandText('!foo', ['!', '.'], () => aliases), 'foo');
    // non-alnum command / lone prefix / empty text / no matching prefix
    assert.equal(parseCommandText('.!!!', prefixes, () => aliases), null);
    assert.equal(parseCommandText('.', prefixes, () => aliases), null);
    assert.equal(parseCommandText('', prefixes, () => aliases), null);
    assert.equal(parseCommandText('#g', prefixes, () => aliases), null);

    // Bounded .get calls: 200-word message with 3-word max alias -> at most 3 lookups
    const spy = new SpyMap([
      ['a b c', 'target'],
      ['fx0', 'other'],
    ]);
    const words = ['fx0'];
    for (let i = 0; i < 199; i++) words.push('w' + i);
    const out = parseCommandText('.' + words.join(' '), ['.'], () => spy);
    assert.equal(out, 'fx0');
    assert.ok(spy.getCalls <= 3, 'expected <= 3 aliasMap.get calls, got ' + spy.getCalls);

    // Empty aliasMap -> 0 alias lookups
    const emptySpy = new SpyMap([]);
    assert.equal(parseCommandText('.hello world', ['.'], () => emptySpy), 'hello');
    assert.equal(emptySpy.getCalls, 0, 'empty aliasMap should skip alias loop');

    // Cached per Map reference (aliasDB replaces Map instance on change, never mutates)
    const refMap = new Map([['a', 'x']]);
    assert.equal(parseCommandText('.a b c', ['.'], () => refMap), 'a');
    assert.equal(parseCommandText('.a b c', ['.'], () => refMap), 'a');

    // pluginManager integration: prefixes + empty diyPrefixes fallback
    pm.setPrefixes([';', '!']);
    assert.equal(pm.getCommandFromMessage('!foo bar'), 'foo');
    assert.equal(pm.getCommandFromMessage('!foo', []), 'foo'); // empty diyPrefixes falls back to getPrefixes()
    assert.equal(pm.getCommandFromMessage('!foo', ['$']), null); // non-empty diyPrefixes overrides
    assert.equal(pm.getCommandFromMessage('$foo', ['$']), 'foo');
    assert.equal(pm.getCommandFromMessage('.foo', []), null); // default '.' no longer active
    assert.equal(pm.getCommandFromMessage({ text: '!cmd arg' }), 'cmd');
    assert.equal(pm.getCommandFromMessage({ text: '' }), null);
    assert.equal(pm.getCommandFromMessage(''), null);
  `);
});

test('plainChat getCommandFromMessage never stats alias.db eagerly', (t) => {
  const tmpDir = makeTempCwd(t);
  const res = runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const pm = require(${PLUGIN_MANAGER_ABS});

    pm.setPrefixes(['.', '/']);
    // Warm up once before patching so initial module/dir setup is excluded.
    pm.getCommandFromMessage('hello world');

    let aliasStatCount = 0;
    const origStatSync = fs.statSync;
    fs.statSync = function (p, ...rest) {
      if (typeof p === 'string' && p.includes('alias.db')) aliasStatCount++;
      return origStatSync.call(this, p, ...rest);
    };
    try {
      for (let i = 0; i < 5000; i++) {
        const msg = i % 2 === 0 ? 'hello world ' + i : '日常聊天消息，不是命令 ' + i;
        assert.equal(pm.getCommandFromMessage(msg), null);
      }
      assert.equal(pm.getCommandFromMessage('hello world'), null);
      assert.equal(aliasStatCount, 0, 'expected 0 statSync calls on alias.db for plain chat, got ' + aliasStatCount);
    } finally {
      fs.statSync = origStatSync;
    }

    const bench = (input, n) => {
      for (let i = 0; i < 20000; i++) pm.getCommandFromMessage(input);
      const start = process.hrtime.bigint();
      for (let i = 0; i < n; i++) pm.getCommandFromMessage(input);
      const elapsedSec = Number(process.hrtime.bigint() - start) / 1e9;
      return Math.round(n / elapsedSec);
    };
    const N = 200000;
    const stringOpsPerSec = bench('hello world plain chat message', N);
    const objectOpsPerSec = bench({ text: 'hello world plain chat message' }, N);
    console.log(JSON.stringify({ plainChatStringOpsPerSec: stringOpsPerSec, plainChatObjectOpsPerSec: objectOpsPerSec }));
  `);
  process.stdout.write(res.stdout);
});
