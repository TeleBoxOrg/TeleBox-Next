'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, afterEach } = require('node:test');
const {
  consumeSecret,
  createDefaultSwitchState,
  loadSwitchState,
  resolveExternalSessionPath,
  saveSwitchState,
  writeSecret,
} = require('../src/utils/versionSwitchState.ts');

const roots = [];

function root() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'telebox-state-'));
  roots.push(value);
  return value;
}

afterEach(() => {
  roots.splice(0).forEach((value) => fs.rmSync(value, { recursive: true, force: true }));
});

test('switch state: defaults both versions to their untouched native sessions', () => {
  const value = createDefaultSwitchState();
  assert.deepEqual(value.sessions.teleproto, { kind: 'native' });
  assert.deepEqual(value.sessions.mtcute, { kind: 'native' });
  assert.equal(value.pendingLogin, null);
  assert.deepEqual(value.stagedSecrets, {});
});

test('switch state: saves atomically and resolves explicit external sessions', () => {
  const home = root();
  const value = createDefaultSwitchState();
  value.sessions.mtcute = {
    kind: 'external',
    path: path.join(home, 'sessions', 'mtcute.db'),
    userId: '42',
  };
  saveSwitchState(value, home);
  assert.deepEqual(loadSwitchState(home), value);
  assert.equal(resolveExternalSessionPath('mtcute', home), path.join(home, 'sessions', 'mtcute.db'));
  assert.equal(resolveExternalSessionPath('teleproto', home), null);
});

test('ephemeral secrets: stores a secret as mode 0600 and consumes it exactly once', () => {
  const home = root();
  const file = writeSecret('2fa-value', 60_000, home);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(consumeSecret(file), '2fa-value');
  assert.equal(fs.existsSync(file), false);
  assert.equal(consumeSecret(file), null);
});

test('ephemeral secrets: rejects and deletes expired secrets', () => {
  const home = root();
  const file = writeSecret('expired', -1, home);
  assert.equal(consumeSecret(file), null);
  assert.equal(fs.existsSync(file), false);
});
