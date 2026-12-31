'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, afterEach } = require('node:test');
const {
  installMatchedPlugins,
  restoreInstalledPlugins,
  executePluginDataMigration,
  restorePluginDataMigration,
} = require('../src/utils/versionSwitchFs.ts');

const roots = [];

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telebox-switch-'));
  roots.push(root);
  return root;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installMatchedPlugins: copies target-native implementations atomically without copying source code', async () => {
  const root = tempRoot();
  const targetRepo = path.join(root, 'target-repo');
  const targetPlugins = path.join(root, 'target-runtime', 'plugins');
  write(path.join(targetRepo, 'ai', 'ai.ts'), '// mtcute native ai');
  write(path.join(targetRepo, 'uai', 'uai.ts'), '// mtcute native uai');
  write(path.join(targetPlugins, 'ai.ts'), '// old target ai');

  const journal = await installMatchedPlugins({
    matches: [
      { name: 'ai', url: 'https://unused/ai.ts' },
      { name: 'uai', url: 'https://unused/uai.ts' },
    ],
    targetPluginRepo: targetRepo,
    targetPluginsDir: targetPlugins,
    backupRoot: path.join(root, 'plugin-backup'),
  });

  assert.equal(fs.readFileSync(path.join(targetPlugins, 'ai.ts'), 'utf8'), '// mtcute native ai');
  assert.equal(fs.readFileSync(path.join(targetPlugins, 'uai.ts'), 'utf8'), '// mtcute native uai');

  restoreInstalledPlugins(journal);
  assert.equal(fs.readFileSync(path.join(targetPlugins, 'ai.ts'), 'utf8'), '// old target ai');
  assert.equal(fs.existsSync(path.join(targetPlugins, 'uai.ts')), false);
});

test('plugin data transaction: deep-merges JSON, copies binary databases, and restores the exact target tree', () => {
  const root = tempRoot();
  const sourceAssets = path.join(root, 'source', 'assets');
  const targetAssets = path.join(root, 'target', 'assets');
  const backup = path.join(root, 'backup');

  write(
    path.join(sourceAssets, 'ai', 'config.json'),
    JSON.stringify({ configs: { mimo: { key: 'new', model: 'm' } }, active: 'mimo' }),
  );
  write(path.join(sourceAssets, 'ai', 'history.db'), Buffer.from('source-db'));
  write(
    path.join(targetAssets, 'ai', 'config.json'),
    JSON.stringify({ configs: { mimo: { key: 'old', type: 'openai' } }, targetOnly: 1 }),
  );
  write(path.join(targetAssets, 'ai', 'history.db'), Buffer.from('target-db'));
  const originalConfig = fs.readFileSync(path.join(targetAssets, 'ai', 'config.json'));
  const originalDb = fs.readFileSync(path.join(targetAssets, 'ai', 'history.db'));

  const journal = executePluginDataMigration({
    plugins: ['ai'],
    sourceAssetsRoot: sourceAssets,
    targetAssetsRoot: targetAssets,
    backupRoot: backup,
  });

  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(targetAssets, 'ai', 'config.json'), 'utf8')),
    {
      configs: { mimo: { key: 'new', model: 'm', type: 'openai' } },
      active: 'mimo',
      targetOnly: 1,
    },
  );
  assert.equal(fs.readFileSync(path.join(targetAssets, 'ai', 'history.db'), 'utf8'), 'source-db');

  restorePluginDataMigration(journal);
  assert.deepEqual(fs.readFileSync(path.join(targetAssets, 'ai', 'config.json')), originalConfig);
  assert.deepEqual(fs.readFileSync(path.join(targetAssets, 'ai', 'history.db')), originalDb);
});

test('plugin data transaction: removes target directories created by a failed migration', () => {
  const root = tempRoot();
  const sourceAssets = path.join(root, 'source', 'assets');
  const targetAssets = path.join(root, 'target', 'assets');
  const backup = path.join(root, 'backup');
  write(path.join(sourceAssets, 'uai', 'config.json'), '{}');

  const journal = executePluginDataMigration({
    plugins: ['uai'],
    sourceAssetsRoot: sourceAssets,
    targetAssetsRoot: targetAssets,
    backupRoot: backup,
  });
  assert.equal(fs.existsSync(path.join(targetAssets, 'uai')), true);

  restorePluginDataMigration(journal);
  assert.equal(fs.existsSync(path.join(targetAssets, 'uai')), false);
});
