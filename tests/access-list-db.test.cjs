'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  AccessListDB,
  AccessListMessagesDB,
} = require('../src/utils/accessListDb.ts');
const { SudoDB } = require('../src/utils/sudoDB.ts');
const { SureDB } = require('../src/utils/sureDB.ts');

const OLD_USERS_SQL = `
      CREATE TABLE IF NOT EXISTS users (
        uid INTEGER PRIMARY KEY,
        username TEXT NOT NULL
      )
    `;
const OLD_CHATS_SQL = `
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      )
    `;
const OLD_MSGS_SQL = `
      CREATE TABLE IF NOT EXISTS msgs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg TEXT NOT NULL UNIQUE,
        redirect TEXT
      )
    `;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-access-list-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function tableSchemas(dbFile, names) {
  const raw = new Database(dbFile, { readonly: true });
  try {
    return raw
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`,
      )
      .all(...names);
  } finally {
    raw.close();
  }
}

test('AccessListDB hierarchy: has/addMsg method sets stay on their original classes', () => {
  assert.equal(Object.getPrototypeOf(SudoDB.prototype), AccessListDB.prototype);
  assert.equal(Object.getPrototypeOf(SureDB.prototype), AccessListMessagesDB.prototype);
  assert.equal(Object.getPrototypeOf(AccessListMessagesDB.prototype), AccessListDB.prototype);
  assert.equal(typeof AccessListDB.prototype.has, 'undefined');
  assert.equal(typeof AccessListDB.prototype.addMsg, 'undefined');
  assert.equal(typeof SudoDB.prototype.has, 'function');
  assert.equal(typeof SureDB.prototype.has, 'undefined');
  assert.equal(typeof AccessListMessagesDB.prototype.addMsg, 'function');
});

test('SudoDB add/del/has/ls and chat round-trip + SQL schema identical to legacy', async () => {
  await withTempDir(async (dir) => {
    const refFile = path.join(dir, 'ref.db');
    const ref = new Database(refFile);
    ref.prepare(OLD_USERS_SQL).run();
    ref.prepare(OLD_CHATS_SQL).run();
    ref.close();

    const file = path.join(dir, 'sudo.db');
    const db = new SudoDB(file);
    try {
      assert.ok(db instanceof AccessListDB);
      assert.deepEqual(db.ls(), []);
      assert.deepEqual(db.lsChats(), []);

      db.add(20, 'bob');
      db.add(10, 'alice');
      assert.equal(db.has(10), true);
      assert.equal(db.has(99), false);
      db.add(10, 'alice-renamed');
      assert.deepEqual(db.ls(), [
        { uid: 10, username: 'alice-renamed' },
        { uid: 20, username: 'bob' },
      ]);

      assert.equal(db.del(10), true);
      assert.equal(db.del(10), false);
      assert.equal(db.has(10), false);
      assert.deepEqual(db.ls(), [{ uid: 20, username: 'bob' }]);

      db.addChat(-100200, 'grp-b');
      db.addChat(-100100, 'grp-a');
      db.addChat(-100200, 'grp-b2');
      assert.deepEqual(db.lsChats(), [
        { id: -100200, name: 'grp-b2' },
        { id: -100100, name: 'grp-a' },
      ]);
      assert.equal(db.delChat(-100100), true);
      assert.equal(db.delChat(-100100), false);
      assert.deepEqual(db.lsChats(), [{ id: -100200, name: 'grp-b2' }]);
    } finally {
      db.close();
    }

    assert.deepEqual(tableSchemas(file, ['users', 'chats']), tableSchemas(refFile, ['users', 'chats']));
  });
});

test('SureDB round-trip, addMsg upsert/lsMsgs ordering/delMsg + SQL schema identical to legacy', async () => {
  await withTempDir(async (dir) => {
    const refFile = path.join(dir, 'ref-sure.db');
    const ref = new Database(refFile);
    ref.prepare(OLD_USERS_SQL).run();
    ref.prepare(OLD_CHATS_SQL).run();
    ref.prepare(OLD_MSGS_SQL).run();
    ref.close();

    const file = path.join(dir, 'sure.db');
    const db = new SureDB(file);
    try {
      assert.ok(db instanceof AccessListDB);
      assert.equal(db.has, undefined);

      db.add(2, 'b');
      db.add(1, 'a');
      assert.deepEqual(db.ls(), [{ uid: 1, username: 'a' }, { uid: 2, username: 'b' }]);
      assert.equal(db.del(1), true);
      assert.deepEqual(db.ls(), [{ uid: 2, username: 'b' }]);

      db.addChat(9, 'c9');
      assert.deepEqual(db.lsChats(), [{ id: 9, name: 'c9' }]);
      assert.equal(db.delChat(9), true);
      assert.deepEqual(db.lsChats(), []);

      db.addMsg('hello');
      db.addMsg('world', '/ping');
      db.addMsg('第三条 😀', '/three');
      assert.deepEqual(db.lsMsgs(), [
        { id: 1, msg: 'hello', redirect: null },
        { id: 2, msg: 'world', redirect: '/ping' },
        { id: 3, msg: '第三条 😀', redirect: '/three' },
      ]);

      // ON CONFLICT(msg) DO UPDATE keeps id and position, replaces redirect.
      db.addMsg('world', '/pong');
      db.addMsg('hello', '/hi');
      assert.deepEqual(db.lsMsgs(), [
        { id: 1, msg: 'hello', redirect: '/hi' },
        { id: 2, msg: 'world', redirect: '/pong' },
        { id: 3, msg: '第三条 😀', redirect: '/three' },
      ]);

      // Clearing redirect back to undefined stores NULL.
      db.addMsg('world');
      assert.deepEqual(db.lsMsgs()[1], { id: 2, msg: 'world', redirect: null });

      assert.equal(db.delMsg(2), true);
      assert.equal(db.delMsg(2), false);
      assert.deepEqual(db.lsMsgs().map((m) => m.id), [1, 3]);
    } finally {
      db.close();
    }

    assert.deepEqual(
      tableSchemas(file, ['users', 'chats', 'msgs']),
      tableSchemas(refFile, ['users', 'chats', 'msgs']),
    );
  });
});

test('legacy DB files created with old CREATE TABLE SQL open with data intact', async () => {
  await withTempDir(async (dir) => {
    const sudoFile = path.join(dir, 'legacy-sudo.db');
    const rawSudo = new Database(sudoFile);
    rawSudo.prepare(OLD_USERS_SQL).run();
    rawSudo.prepare(OLD_CHATS_SQL).run();
    rawSudo.prepare('INSERT INTO users (uid, username) VALUES (?, ?)').run(7, 'legacy-user');
    rawSudo.prepare('INSERT INTO chats (id, name) VALUES (?, ?)').run(77, 'legacy-chat');
    rawSudo.close();

    const sudo = new SudoDB(sudoFile);
    try {
      assert.deepEqual(sudo.ls(), [{ uid: 7, username: 'legacy-user' }]);
      assert.equal(sudo.has(7), true);
      assert.deepEqual(sudo.lsChats(), [{ id: 77, name: 'legacy-chat' }]);
    } finally {
      sudo.close();
    }

    const sureFile = path.join(dir, 'legacy-sure.db');
    const rawSure = new Database(sureFile);
    rawSure.prepare(OLD_USERS_SQL).run();
    rawSure.prepare(OLD_CHATS_SQL).run();
    rawSure.prepare(OLD_MSGS_SQL).run();
    rawSure.prepare('INSERT INTO users (uid, username) VALUES (?, ?)').run(8, 'legacy-sure');
    rawSure.prepare('INSERT INTO msgs (msg, redirect) VALUES (?, ?)').run('m1', 'r1');
    rawSure.close();

    const sure = new SureDB(sureFile);
    try {
      assert.deepEqual(sure.ls(), [{ uid: 8, username: 'legacy-sure' }]);
      assert.deepEqual(sure.lsMsgs(), [{ id: 1, msg: 'm1', redirect: 'r1' }]);
      sure.addMsg('m2');
      assert.deepEqual(sure.lsMsgs().map((m) => m.msg), ['m1', 'm2']);
    } finally {
      sure.close();
    }
  });
});
