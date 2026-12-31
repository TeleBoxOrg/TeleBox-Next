'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

function makeTmpDir(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-bot-lazy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      paths: { '@utils/*': [path.join(root, 'src/utils/*')] },
    },
  }));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmpDir, 'node_modules'), 'dir');
  return tmpDir;
}

function runChild(tmpDir, childJs) {
  const res = spawnSync(process.execPath, [
    '-r', 'tsconfig-paths/register',
    '-r', path.join(root, 'scripts/esbuild-register.cjs'),
    '-e', childJs,
  ], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, TMPDIR: os.tmpdir() } });
  assert.equal(res.status, 0, `child failed: ${res.stderr}\n${res.stdout}`);
  const line = res.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  assert.ok(line, `no JSON line in child stdout: ${res.stdout}`);
  return line;
}

test('importing botService and calling buildOpenKeyboard does not load telegraf', (t) => {
  const tmpDir = makeTmpDir(t);
  const servicePath = path.join(root, 'src/utils/panel/botService.ts');
  const menuPath = path.join(root, 'src/utils/panel/menuButton.ts');
  const out = runChild(tmpDir, `
    const { buildOpenKeyboard } = require(${JSON.stringify(servicePath)});
    const { webAppUrl } = require(${JSON.stringify(menuPath)});
    const kb = buildOpenKeyboard('https://example.org');
    const telegrafLoaded = Object.keys(require.cache).some((k) => k.includes('node_modules/telegraf'));
    process.stdout.write(JSON.stringify({ telegrafLoaded, kb, expectedUrl: webAppUrl('https://example.org') }));
  `);
  const result = JSON.parse(out);
  assert.equal(result.telegrafLoaded, false);
  assert.deepEqual(result.kb, {
    reply_markup: { inline_keyboard: [[{ text: '打开管理面板', web_app: { url: result.expectedUrl }, hide: false }]] },
  });
});

test('buildOpenKeyboard matches real telegraf Markup payload byte-for-byte', (t) => {
  const tmpDir = makeTmpDir(t);
  const servicePath = path.join(root, 'src/utils/panel/botService.ts');
  const menuPath = path.join(root, 'src/utils/panel/menuButton.ts');
  const out = runChild(tmpDir, `
    const assert = require('node:assert/strict');
    const { Markup } = require('telegraf');
    const { buildOpenKeyboard } = require(${JSON.stringify(servicePath)});
    const { webAppUrl } = require(${JSON.stringify(menuPath)});
    const url = webAppUrl('https://example.org');
    const real = Markup.inlineKeyboard([[Markup.button.webApp('打开管理面板', url)]]);
    const kb = buildOpenKeyboard('https://example.org');
    // Telegraf wraps the payload in a Markup instance with .reply_markup and a
    // default hide:false flag on each button; the HTTP spread of both is identical.
    assert.deepStrictEqual(kb, { ...real });
    assert.equal(JSON.stringify(kb), JSON.stringify(real));
    process.stdout.write(JSON.stringify({ match: true, kb }));
  `);
  const result = JSON.parse(out);
  assert.equal(result.match, true);
});
