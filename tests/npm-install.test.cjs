'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { test } = require('node:test');
const { npm_install } = require('../src/utils/npm_install.ts');

function mockExecFileSync(t, impl) {
  const calls = [];
  t.mock.method(childProcess, 'execFileSync', (...args) => {
    calls.push(args);
    return impl(...args);
  });
  return calls;
}

test('repeated npm_install of same uninstalled package runs npm only once', (t) => {
  const pkg = 'tb-fake-uninstalled-package-next-xyz-1';
  const calls = mockExecFileSync(t, () => 'ok');

  assert.equal(npm_install(pkg), undefined);
  assert.equal(npm_install(pkg), undefined);
  assert.equal(npm_install(pkg, undefined), undefined);

  assert.equal(calls.length, 1);
  assert.ok(calls[0][1].includes(pkg));
});

test('explicit different version triggers a fresh install', (t) => {
  const pkg = 'tb-fake-uninstalled-package-next-xyz-2';
  const calls = mockExecFileSync(t, () => 'ok');

  npm_install(pkg, '1.0.0');
  npm_install(pkg, '1.0.0');
  npm_install(pkg, '2.0.0');
  npm_install(pkg, '2.0.0');

  assert.equal(calls.length, 2);
  assert.ok(calls[0][1].includes('tb-fake-uninstalled-package-next-xyz-2@1.0.0'));
  assert.ok(calls[1][1].includes('tb-fake-uninstalled-package-next-xyz-2@2.0.0'));
});

test('failed install is not cached and retries with the exact same error', (t) => {
  const pkg = 'tb-fake-uninstalled-package-next-xyz-3';
  const boom = new Error('simulated npm failure');
  let attempt = 0;
  const calls = mockExecFileSync(t, () => {
    attempt += 1;
    if (attempt === 1) throw boom;
    return 'ok';
  });

  assert.throws(() => npm_install(pkg), (err) => err === boom);
  assert.equal(npm_install(pkg), undefined);
  assert.equal(npm_install(pkg), undefined);
  assert.equal(calls.length, 2);
});

test('already-installed package (esbuild) never calls execFileSync', (t) => {
  const calls = mockExecFileSync(t, () => 'ok');
  npm_install('esbuild');
  npm_install('esbuild');
  assert.equal(calls.length, 0);
});
