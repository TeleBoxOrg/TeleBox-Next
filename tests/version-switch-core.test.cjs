'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  buildCompatibilityReport,
  chooseSessionSource,
  extractTelegramLoginCode,
  matchPlugins,
  mergeJsonConfig,
  planPluginDataMigration,
  planSwitch,
  verifyTargetIdentity,
} = require('../src/utils/versionSwitchCore.ts');

test('extractTelegramLoginCode: extracts a five digit code from Telegram service messages', () => {
  assert.equal(
    extractTelegramLoginCode('Login code: 12345. Do not give this code to anyone.'),
    '12345',
  );
});

test('extractTelegramLoginCode: supports localized messages and spaced codes', () => {
  assert.equal(extractTelegramLoginCode('登录验证码：1 2 3 4 5。请勿转发。'), '12345');
});

test('extractTelegramLoginCode: does not accept arbitrary messages without login-code context', () => {
  assert.equal(extractTelegramLoginCode('订单号 12345 已处理'), null);
});

test('chooseSessionSource: keeps the native session untouched by default', () => {
  assert.deepEqual(chooseSessionSource(undefined, '/native/session.db'), {
    kind: 'native',
    path: '/native/session.db',
  });
});

test('chooseSessionSource: uses an external session only when explicitly configured', () => {
  assert.deepEqual(chooseSessionSource('/switch/mtcute/session.db', '/native/session.db'), {
    kind: 'external',
    path: '/switch/mtcute/session.db',
  });
});

test('verifyTargetIdentity: rejects a session logged in as a different Telegram account', () => {
  assert.throws(() => verifyTargetIdentity('7041948142', '1000000000'), /identity mismatch/i);
});

test('verifyTargetIdentity: accepts the same Telegram account', () => {
  assert.equal(verifyTargetIdentity('7041948142', '7041948142'), undefined);
});

test('buildCompatibilityReport: lists version-specific plugins without treating them as interchangeable', () => {
  assert.deepEqual(
    buildCompatibilityReport(
      ['agent.ts', 'nodeseek.ts', 'say.ts'],
      ['agent.ts', 'mtcute_only.ts'],
    ),
    {
      common: ['agent.ts'],
      teleprotoOnly: ['nodeseek.ts', 'say.ts'],
      mtcuteOnly: ['mtcute_only.ts'],
    },
  );
});

test('matchPlugins: installs only target-native plugins present in the target repository', () => {
  assert.deepEqual(
    matchPlugins(
      ['ai.ts', 'uai.ts', 'nodeseek.ts', 'local-only.ts.backup'],
      {
        ai: { url: 'https://example/teleproto/ai.ts' },
        uai: { url: 'https://example/teleproto/uai.ts' },
        nodeseek: { url: 'https://example/teleproto/nodeseek.ts' },
      },
      {
        ai: { url: 'https://example/mtcute/ai.ts' },
        uai: { url: 'https://example/mtcute/uai.ts' },
        mtcute_only: { url: 'https://example/mtcute/only.ts' },
      },
    ),
    {
      install: [
        { name: 'ai', url: 'https://example/mtcute/ai.ts' },
        { name: 'uai', url: 'https://example/mtcute/uai.ts' },
      ],
      unavailable: ['nodeseek'],
    },
  );
});

test('mergeJsonConfig: preserves target-only defaults while source runtime data wins', () => {
  assert.deepEqual(
    mergeJsonConfig(
      {
        configs: { mimo: { key: 'source-key', model: 'new-model' } },
        currentChatTag: 'mimo',
        conversations: { chat1: ['new'] },
      },
      {
        configs: {
          mimo: { key: 'old-key', type: 'openai' },
          targetOnly: { key: 'keep' },
        },
        targetSchemaVersion: 2,
        conversations: { old: ['keep'] },
      },
    ),
    {
      configs: {
        mimo: { key: 'source-key', model: 'new-model', type: 'openai' },
        targetOnly: { key: 'keep' },
      },
      currentChatTag: 'mimo',
      targetSchemaVersion: 2,
      conversations: { chat1: ['new'], old: ['keep'] },
    },
  );
});

test('planPluginDataMigration: plans recursive assets migration only for matched plugins and backs up target first', () => {
  assert.deepEqual(
    planPluginDataMigration({
      plugins: ['ai', 'uai'],
      sourceAssetsRoot: '/teleproto/assets',
      targetAssetsRoot: '/mtcute/assets',
      backupRoot: '/switch/backups/tx-1/assets',
    }),
    [
      {
        kind: 'backup',
        plugin: 'ai',
        from: '/mtcute/assets/ai',
        to: '/switch/backups/tx-1/assets/ai',
      },
      {
        kind: 'merge-tree',
        plugin: 'ai',
        from: '/teleproto/assets/ai',
        to: '/mtcute/assets/ai',
      },
      {
        kind: 'backup',
        plugin: 'uai',
        from: '/mtcute/assets/uai',
        to: '/switch/backups/tx-1/assets/uai',
      },
      {
        kind: 'merge-tree',
        plugin: 'uai',
        from: '/teleproto/assets/uai',
        to: '/mtcute/assets/uai',
      },
    ],
  );
});

test('planSwitch: stops the source only after the target session is ready and schedules rollback', () => {
  assert.deepEqual(
    planSwitch({
      source: 'teleproto',
      target: 'mtcute',
      targetSessionReady: true,
      timeoutMs: 60_000,
    }),
    [
      { kind: 'stop', version: 'teleproto' },
      { kind: 'start', version: 'mtcute' },
      { kind: 'wait-ready', version: 'mtcute', timeoutMs: 60_000 },
      { kind: 'rollback-on-failure', version: 'teleproto' },
    ],
  );
});

test('planSwitch: refuses to stop the source when target session is not ready', () => {
  assert.throws(
    () =>
      planSwitch({
        source: 'teleproto',
        target: 'mtcute',
        targetSessionReady: false,
        timeoutMs: 60_000,
      }),
    /target session is not ready/i,
  );
});
