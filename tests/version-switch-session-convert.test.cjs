'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONVERT_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts');
const CONTROLLER_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchController.ts');
const PROCESS_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'process.ts');
const INSTALL_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'install.ts');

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

function makeLengthPrefixedSession({ dcId, ip, port, authKey }) {
  const ipBytes = Buffer.from(ip, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(ipBytes.length, 0);
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  const raw = Buffer.concat([
    Buffer.from([dcId]),
    len,
    ipBytes,
    portBuf,
    Buffer.from(authKey),
  ]);
  return `1${raw.toString('base64')}`;
}

function makePackedIpv4Session({ dcId, ip, port, authKey }) {
  const octets = ip.split('.').map(Number);
  assert.equal(octets.length, 4);
  const raw = Buffer.alloc(263);
  raw[0] = dcId;
  raw.set(octets, 1);
  raw.writeUInt16BE(port, 5);
  Buffer.from(authKey).copy(raw, 7);
  return `1${raw.toString('base64')}`;
}

function makePackedIpv6Session({ dcId, ipv6Bytes, port, authKey }) {
  assert.equal(ipv6Bytes.length, 16);
  const raw = Buffer.alloc(275);
  raw[0] = dcId;
  Buffer.from(ipv6Bytes).copy(raw, 1);
  raw.writeUInt16BE(port, 17);
  Buffer.from(authKey).copy(raw, 19);
  return `1${raw.toString('base64')}`;
}

function ipv6ToBytes(ip) {
  // Expand a canonical/compressed IPv6 to 16 bytes for fixture building.
  const zones = ip.split('::');
  const parseGroups = (part) =>
    part === '' ? [] : part.split(':').flatMap((g) => {
      if (g.includes('.')) {
        const o = g.split('.').map(Number);
        return [((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16)];
      }
      return [g];
    });
  const head = parseGroups(zones[0] || '');
  const tail = zones.length > 1 ? parseGroups(zones[1]) : [];
  const fill = zones.length > 1 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail];
  assert.equal(groups.length, 8, `bad ipv6 fixture ${ip}`);
  const buf = Buffer.alloc(16);
  groups.forEach((g, i) => buf.writeUInt16BE(parseInt(g, 16), i * 2));
  return buf;
}

/**
 * Run TS code in an isolated child with temp HOME/cwd and mirrored real
 * node_modules for the mtcute runtime (read-only symlink into a temp repo).
 */
function runIsolated(tmpRoot, { code, cwd, env = {}, timeoutMs = 90_000 }) {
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
    'TELEBOX_SOURCE_CONFIG',
    'TELEBOX_MTCUTE_SESSION_DB',
    'SWITCH_SOURCE',
    'SWITCH_TARGET',
    'SWITCH_SKIP_LOGIN',
    'SWITCH_HOME',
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

// ---------------------------------------------------------------------------
// 1. parseTeleprotoSession unit tests
// ---------------------------------------------------------------------------

test('parseTeleprotoSession parses length-prefixed IPv4/IPv6 sessions', () => {
  withTempDir('tb-sc-parse-len-', (tmp) => {
    const authKey = crypto.randomBytes(256);
    const ipv4Session = makeLengthPrefixedSession({
      dcId: 2,
      ip: '149.154.167.91',
      port: 443,
      authKey,
    });
    const ipv6Session = makeLengthPrefixedSession({
      dcId: 4,
      ip: '2001:db8::ff00:42:8329',
      port: 5222,
      authKey,
    });

    const out = runIsolated(tmp, {
      code: `
        const mod = require(${JSON.stringify(CONVERT_TS)});
        const s4 = mod.parseTeleprotoSession(${JSON.stringify(ipv4Session)});
        const s6 = mod.parseTeleprotoSession(${JSON.stringify(ipv6Session)});
        const toHex = (u8) => Buffer.from(u8).toString('hex');
        writeResult({
          s4: { ...s4, authKey: toHex(s4.authKey) },
          s6: { ...s6, authKey: toHex(s6.authKey) },
          keyHex: ${JSON.stringify(authKey.toString('hex'))},
          pathsJsonExists: fs.existsSync(path.join(process.env.HOME, '.telebox-switch', 'paths.json')),
        });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    assert.deepEqual(
      { ...out.json.s4, authKey: undefined },
      { dcId: 2, ipAddress: '149.154.167.91', ipv6: false, port: 443, authKey: undefined },
    );
    assert.equal(out.json.s4.authKey, out.json.keyHex);
    assert.equal(out.json.s6.dcId, 4);
    assert.equal(out.json.s6.ipAddress, '2001:db8::ff00:42:8329');
    assert.equal(out.json.s6.ipv6, true);
    assert.equal(out.json.s6.port, 5222);
    assert.equal(out.json.s6.authKey, out.json.keyHex);
    assert.equal(out.json.pathsJsonExists, false, 'importing converter must not touch paths.json');
  });
});

test('parseTeleprotoSession parses packed raw Telethon IPv4/IPv6 sessions (and base64 variants)', () => {
  withTempDir('tb-sc-parse-packed-', (tmp) => {
    const authKey = crypto.randomBytes(256);
    const packedV4 = makePackedIpv4Session({
      dcId: 2,
      ip: '149.154.167.91',
      port: 443,
      authKey,
    });
    assert.equal(packedV4.slice(1).length, 352, 'packed IPv4 base64 body is 352 chars');

    const v6Bytes = ipv6ToBytes('2001:db8::ff00:42:8329');
    const packedV6 = makePackedIpv6Session({
      dcId: 2,
      ipv6Bytes: v6Bytes,
      port: 443,
      authKey,
    });
    const zeroV6 = makePackedIpv6Session({
      dcId: 3,
      ipv6Bytes: Buffer.alloc(16),
      port: 8443,
      authKey,
    });

    // URL-safe unpadded variant of the packed IPv4 session
    const urlSafe = '1' + Buffer.from(packedV4.slice(1), 'base64').toString('base64url').replace(/=+$/, '');
    assert.ok(!urlSafe.includes('+') && !urlSafe.includes('/') && !urlSafe.includes('='));

    const out = runIsolated(tmp, {
      code: `
        const mod = require(${JSON.stringify(CONVERT_TS)});
        const toHex = (u8) => Buffer.from(u8).toString('hex');
        const parse = (s) => { const r = mod.parseTeleprotoSession(s); return { ...r, authKey: toHex(r.authKey) }; };
        writeResult({
          packedV4: parse(${JSON.stringify(packedV4)}),
          packedV6: parse(${JSON.stringify(packedV6)}),
          zeroV6: parse(${JSON.stringify(zeroV6)}),
          urlSafe: parse(${JSON.stringify(urlSafe)}),
          keyHex: ${JSON.stringify(authKey.toString('hex'))},
        });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(out.json.packedV4.dcId, 2);
    assert.equal(out.json.packedV4.ipAddress, '149.154.167.91');
    assert.equal(out.json.packedV4.ipv6, false);
    assert.equal(out.json.packedV4.port, 443);
    assert.equal(out.json.packedV4.authKey, out.json.keyHex);

    assert.equal(out.json.packedV6.ipAddress, '2001:db8::ff00:42:8329');
    assert.equal(out.json.packedV6.ipv6, true);
    assert.equal(out.json.packedV6.dcId, 2);
    assert.equal(out.json.packedV6.port, 443);
    assert.equal(out.json.packedV6.authKey, out.json.keyHex);
    assert.equal(net.isIP(out.json.packedV6.ipAddress), 6);

    assert.equal(out.json.zeroV6.ipAddress, '::');
    assert.equal(out.json.zeroV6.ipv6, true);
    assert.equal(out.json.zeroV6.dcId, 3);
    assert.equal(out.json.zeroV6.port, 8443);

    assert.deepEqual(out.json.urlSafe, out.json.packedV4);
  });
});

test('parseTeleprotoSession rejects invalid inputs without leaking session/authKey bytes', () => {
  withTempDir('tb-sc-parse-invalid-', (tmp) => {
    const authKey = crypto.randomBytes(256);
    const badPort = makePackedIpv4Session({
      dcId: 2,
      ip: '149.154.167.91',
      port: 443,
      authKey,
    });
    // port 0 packed ipv4
    const port0Raw = Buffer.from(badPort.slice(1), 'base64');
    port0Raw.writeUInt16BE(0, 5);
    const port0 = `1${port0Raw.toString('base64')}`;
    const dc0Raw = Buffer.from(badPort.slice(1), 'base64');
    dc0Raw[0] = 0;
    const dc0 = `1${dc0Raw.toString('base64')}`;
    const truncated = `1${Buffer.from(badPort.slice(1), 'base64').subarray(0, 200).toString('base64')}`;
    // length-prefixed layout with a 255-byte authKey (wrong key length)
    const shortKeyIp = Buffer.from('8.8.8.8', 'utf8');
    const shortKeyLen = Buffer.alloc(2);
    shortKeyLen.writeUInt16BE(shortKeyIp.length, 0);
    const shortKeyPort = Buffer.alloc(2);
    shortKeyPort.writeUInt16BE(443, 0);
    const shortKeyRaw = Buffer.concat([
      Buffer.from([2]),
      shortKeyLen,
      shortKeyIp,
      shortKeyPort,
      authKey.subarray(0, 255),
    ]);
    const shortKey = `1${shortKeyRaw.toString('base64')}`;

    const secretSubstring = badPort.slice(1, 40);
    const keyHexPrefix = authKey.subarray(0, 8).toString('hex');

    const out = runIsolated(tmp, {
      code: `
        const mod = require(${JSON.stringify(CONVERT_TS)});
        const cases = {
          empty: '',
          wrongPrefix: '2abc',
          onlyPrefix: '1',
          truncated: ${JSON.stringify(truncated)},
          port0: ${JSON.stringify(port0)},
          dc0: ${JSON.stringify(dc0)},
          shortKey: ${JSON.stringify(shortKey)},
        };
        const errors = {};
        for (const [name, input] of Object.entries(cases)) {
          try {
            mod.parseTeleprotoSession(input);
            errors[name] = null;
          } catch (err) {
            errors[name] = err.message;
          }
        }
        writeResult({ errors });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    for (const [name, message] of Object.entries(out.json.errors)) {
      assert.ok(typeof message === 'string' && message.length > 0, `${name} must throw with message`);
      assert.ok(!message.includes(secretSubstring), `${name} error must not leak session payload`);
      assert.ok(!message.includes(keyHexPrefix), `${name} error must not leak authKey`);
      assert.ok(!/RangeError|Offset is outside/i.test(message), `${name} must not surface raw RangeError`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Real end-to-end conversion round-trip + CLI entry
// ---------------------------------------------------------------------------

function makeConvertEnv(tmp, { session, apiId = 12345, apiHash = 'deadbeef' }) {
  const teleRoot = path.join(tmp, 'teleproto');
  const mtcuteRoot = path.join(tmp, 'mtcute');
  const switchHome = path.join(tmp, 'switch-home');
  fs.mkdirSync(teleRoot, { recursive: true });
  fs.mkdirSync(mtcuteRoot, { recursive: true });
  fs.writeFileSync(
    path.join(teleRoot, 'config.json'),
    JSON.stringify({ api_id: apiId, api_hash: apiHash, session }),
  );
  fs.writeFileSync(
    path.join(mtcuteRoot, 'config.json'),
    JSON.stringify({ api_id: apiId, api_hash: apiHash }),
  );
  return { teleRoot, mtcuteRoot, switchHome };
}

test('convertSessionForSwitch round-trips a packed Telethon IPv4 session (offline) and CLI writes state.json', () => {
  withTempDir('tb-sc-e2e-', (tmp) => {
    // The converter dynamically imports @mtcute/* and opens SQLite via better-sqlite3.
    // Give the temp mtcute root access to the worktree's node_modules (symlink only,
    // never mutated) so no npm install is needed.
    const authKey = crypto.randomBytes(256);
    const packedSession = makePackedIpv4Session({
      dcId: 2,
      ip: '149.154.167.91',
      port: 443,
      authKey,
    });
    const { teleRoot, mtcuteRoot, switchHome } = makeConvertEnv(tmp, {
      session: packedSession,
    });
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(mtcuteRoot, 'node_modules'));
    fs.mkdirSync(path.join(mtcuteRoot, 'scripts'), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
      path.join(mtcuteRoot, 'scripts', 'esbuild-register.cjs'),
    );

    const outDb = path.join(switchHome, 'sessions', 'mtcute.db');

    const converted = runIsolated(tmp, {
      cwd: mtcuteRoot,
      timeoutMs: 60_000,
      env: {
        TELEBOX_TELEPROTO_ROOT: teleRoot,
        TELEBOX_MTCUTE_ROOT: mtcuteRoot,
        SWITCH_HOME: switchHome,
      },
      code: `
        (async () => {
          const mod = require(${JSON.stringify(CONVERT_TS)});
          const forward = await mod.convertSessionForSwitch('teleproto', 'mtcute', ${JSON.stringify(switchHome)});
          writeResult({ forward });
        })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
      `,
    });
    assert.equal(
      converted.status,
      0,
      `teleproto→mtcute failed:\nstdout:\n${converted.stdout}\nstderr:\n${converted.stderr}`,
    );
    assert.equal(converted.json.forward.path, outDb);
    assert.ok(fs.existsSync(outDb), 'mtcute.db must be written');

    // Now convert back mtcute → teleproto using the produced DB
    fs.writeFileSync(
      path.join(mtcuteRoot, 'config.json'),
      JSON.stringify({
        api_id: 12345,
        api_hash: 'deadbeef',
        _switchSessionPath: outDb,
      }),
    );
    const back = runIsolated(tmp, {
      cwd: mtcuteRoot,
      timeoutMs: 60_000,
      env: {
        TELEBOX_TELEPROTO_ROOT: teleRoot,
        TELEBOX_MTCUTE_ROOT: mtcuteRoot,
        SWITCH_HOME: switchHome,
      },
      code: `
        (async () => {
          const mod = require(${JSON.stringify(CONVERT_TS)});
          const backward = await mod.convertSessionForSwitch('mtcute', 'teleproto', ${JSON.stringify(switchHome)});
          const session = fs.readFileSync(backward.path, 'utf8').trim();
          const parsed = mod.parseTeleprotoSession(session);
          writeResult({
            backward,
            parsed: { ...parsed, authKey: Buffer.from(parsed.authKey).toString('hex') },
          });
        })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
      `,
    });
    assert.equal(
      back.status,
      0,
      `mtcute→teleproto failed:\nstdout:\n${back.stdout}\nstderr:\n${back.stderr}`,
    );
    assert.equal(back.json.parsed.dcId, 2);
    assert.equal(back.json.parsed.ipAddress, '149.154.167.91');
    assert.equal(back.json.parsed.port, 443);
    assert.equal(back.json.parsed.authKey, authKey.toString('hex'));

    // CLI entry with temp env roots + state.json assertion
    const cliEnv = {
      ...process.env,
      HOME: path.join(tmp, 'cli-home'),
      XDG_CACHE_HOME: path.join(tmp, 'xdg-cache'),
      NODE_OPTIONS: '',
      PATH: '/usr/bin:/bin',
      TELEBOX_TELEPROTO_ROOT: teleRoot,
      TELEBOX_MTCUTE_ROOT: mtcuteRoot,
      SWITCH_HOME: switchHome,
      SWITCH_SOURCE: 'teleproto',
      SWITCH_TARGET: 'mtcute',
    };
    fs.mkdirSync(cliEnv.HOME, { recursive: true });
    const { buildDirectNodeArgs } = require(PROCESS_TS);
    const cli = spawnSync(
      process.execPath,
      buildDirectNodeArgs(mtcuteRoot, path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts')),
      {
        cwd: mtcuteRoot,
        env: cliEnv,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    assert.equal(cli.status, 0, `CLI failed:\nstdout:\n${cli.stdout}\nstderr:\n${cli.stderr}`);
    const state = JSON.parse(fs.readFileSync(path.join(switchHome, 'state.json'), 'utf8'));
    assert.equal(state.sessions.mtcute.kind, 'external');
    assert.equal(state.sessions.mtcute.path, outDb);
    assert.ok(state.sessions.mtcute.path.startsWith(switchHome), 'state path must stay inside tmp SWITCH_HOME');
    assert.equal(
      fs.existsSync(path.join(cliEnv.HOME, '.telebox-switch', 'state.json')),
      false,
      'must never touch real ~/.telebox-switch',
    );

    // Error path CLI: missing config.json → exit 1 + meaningful Fatal message
    const badTeleRoot = path.join(tmp, 'teleproto-missing');
    fs.mkdirSync(badTeleRoot, { recursive: true });
    const bad = spawnSync(
      process.execPath,
      buildDirectNodeArgs(mtcuteRoot, path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchSessionConvert.ts')),
      {
        cwd: mtcuteRoot,
        env: {
          ...cliEnv,
          TELEBOX_TELEPROTO_ROOT: badTeleRoot,
          SWITCH_HOME: path.join(tmp, 'bad-switch-home'),
        },
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /\[session-convert\] Fatal:/);
    assert.match(bad.stderr, /config\.json|找不到/);
    assert.ok(!/RangeError|Offset is outside/i.test(bad.stderr), 'must not surface raw parser RangeError');
  });
});

// ---------------------------------------------------------------------------
// 3. formatSessionConvertError unit tests
// ---------------------------------------------------------------------------

test('formatSessionConvertError surfaces native ABI root cause within first 199 chars', () => {
  withTempDir('tb-sc-fmt-', (tmp) => {
    const stderr = [
      'CommonJS bundles are deprecated. Learn more about switching to ESM',
      '(node:12345) ExperimentalWarning: something',
      'The module \'/tmp/x/node_modules/@mtcute/node/node_modules/better-sqlite3/build/Release/better_sqlite3.node\' was compiled against a different Node.js version using',
      'NODE_MODULE_VERSION 127. This version of Node.js requires',
      'NODE_MODULE_VERSION 137. Please try re-compiling or re-installing',
      'the module (for instance, using `npm rebuild` or `npm install`).',
    ].join('\n');
    const stackStderr = [
      '[@mtcute/node] CommonJS bundles are deprecated. They will be removed completely in one of the upcoming releases. No support is provided for CommonJS users. Please consider switching to ESM, it is 2027 already.',
      '[@mtcute/node] Learn more about switching to ESM: https://gist.github.com/sindresorhus/a39789f98801d908bbc7ff3ecc99d99c',
      '[session-convert] Fatal: teleproto session 无法解析：解码后长度 100 字节不符合受支持的格式或字段无效',
      '    at parseTeleprotoSession (/a/b/versionSwitchSessionConvert.ts:123:11)',
      '    at main (/a/b/versionSwitchSessionConvert.ts:520:3)',
    ].join('\n');
    const out = runIsolated(tmp, {
      code: `
        const mod = require(${JSON.stringify(CONTROLLER_TS)});
        const msg = mod.formatSessionConvertError('teleproto', 'mtcute', {
          status: 1,
          signal: null,
          stderr: ${JSON.stringify(stderr)},
        });
        const stackMsg = mod.formatSessionConvertError('teleproto', 'mtcute', {
          status: 1,
          signal: null,
          stderr: ${JSON.stringify(stackStderr)},
        });
        const ansiMsg = mod.formatSessionConvertError('teleproto', 'mtcute', {
          status: 1,
          signal: null,
          stderr: '[session-convert] Fatal: \\x1b[31mboom\\x1b[0m',
        });
        const sigMsg = mod.formatSessionConvertError('teleproto', 'teleproto', {
          status: null,
          signal: 'SIGKILL',
          stderr: '',
        });
        const errMsg = mod.formatSessionConvertError('mtcute', 'teleproto', {
          status: null,
          signal: null,
          error: new Error('spawn ENOENT'),
        });
        const len = msg.length;
        const prefix = msg.slice(0, 199);
        writeResult({ msg, stackMsg, ansiMsg, sigMsg, errMsg, len, prefix });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    const { msg, stackMsg, ansiMsg, sigMsg, errMsg, len, prefix } = out.json;
    assert.ok(len < 1800, `message must stay under 1800 chars, got ${len}`);
    assert.match(prefix, /NODE_MODULE_VERSION 127/);
    assert.match(prefix, /NODE_MODULE_VERSION 137/);
    assert.match(msg, /NODE_MODULE_VERSION 127/);
    assert.match(msg, /controller\.log/);
    assert.ok(!msg.includes('CommonJS bundles are deprecated'), 'banner noise filtered');
    assert.ok(!msg.includes('ExperimentalWarning'), 'warnings filtered');
    const [stackFirstLine, stackReasonLine = ''] = stackMsg.split('\n');
    assert.ok(!stackFirstLine.includes('at parseTeleprotoSession'), 'first line must not include stack frames');
    assert.ok(!stackFirstLine.includes('versionSwitchSessionConvert.ts:'), 'first line must not include stack locations');
    assert.ok(!stackReasonLine.includes('at parseTeleprotoSession'), '原因 line must not include stack frames');
    assert.ok(!stackReasonLine.includes('versionSwitchSessionConvert.ts:'), '原因 line must not include stack locations');
    assert.match(stackMsg, /解码后长度 100/);
    assert.ok(!stackMsg.includes('CommonJS bundles are deprecated'), 'banner noise filtered with stack frames');
    assert.ok(ansiMsg.includes('boom') && !/\x1b\[/.test(ansiMsg), 'ANSI stripped');
    assert.match(sigMsg, /SIGKILL/);
    assert.match(sigMsg, /120s/);
    assert.match(errMsg, /spawn ENOENT/);
  });
});

// ---------------------------------------------------------------------------
// 4. Native module helpers (hermetic, never invokes real npm/git)
// ---------------------------------------------------------------------------

test('collectBetterSqlite3Dirs finds root and nested better-sqlite3 dirs and ignores fake node_modules', () => {
  withTempDir('tb-sc-native-', (tmp) => {
    const out = runIsolated(tmp, {
      code: `
        const install = require(${JSON.stringify(INSTALL_TS)});
        const repo = path.join(${JSON.stringify(tmp)}, 'repo');
        fs.mkdirSync(path.join(repo, 'node_modules', 'some-dep'), { recursive: true });
        const fakeDirs = install.collectBetterSqlite3Dirs(repo);
        fs.rmSync(repo, { recursive: true, force: true });

        const mk = (dir) => {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'package.json'), '{}');
        };
        mk(path.join(repo, 'node_modules', 'better-sqlite3'));
        mk(path.join(repo, 'node_modules', '@mtcute', 'node', 'node_modules', 'better-sqlite3'));
        mk(path.join(repo, 'node_modules', 'some-pkg', 'node_modules', 'better-sqlite3'));
        // no package.json → ignored
        fs.mkdirSync(path.join(repo, 'node_modules', 'fake-pkg', 'node_modules', 'better-sqlite3'), { recursive: true });
        const dirs = install.collectBetterSqlite3Dirs(repo);
        writeResult({ fakeDirs, dirs });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    assert.deepEqual(out.json.fakeDirs, []);
    assert.deepEqual(out.json.dirs, [
      path.join(tmp, 'repo', 'node_modules', 'better-sqlite3'),
      path.join(tmp, 'repo', 'node_modules', '@mtcute', 'node', 'node_modules', 'better-sqlite3'),
      path.join(tmp, 'repo', 'node_modules', 'some-pkg', 'node_modules', 'better-sqlite3'),
    ]);
  });
});

test('ensureNativeModulesCompatible no-ops on fake repos and rebuilds failing better-sqlite3 via injected spawn', () => {
  withTempDir('tb-sc-native-rebuild-', (tmp) => {
    const out = runIsolated(tmp, {
      code: `
        const install = require(${JSON.stringify(INSTALL_TS)});
        // 1) Fake repo without better-sqlite3 → no probe/no npm.
        const fake = path.join(${JSON.stringify(tmp)}, 'fake');
        fs.mkdirSync(path.join(fake, 'node_modules', 'some-dep'), { recursive: true });
        let calls = 0;
        install.ensureNativeModulesCompatible(fake, 'fake', {
          spawnSyncImpl: () => { calls++; return { status: 0 }; },
        });

        // 2) Real better-sqlite3 stub that throws "boom ABI" until rebuilt.
        const repo = path.join(${JSON.stringify(tmp)}, 'repo');
        const pkgDir = path.join(repo, 'node_modules', 'better-sqlite3');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
        const broken = 'throw new Error("boom ABI");\\n';
        const fixed = 'module.exports = class { constructor(){ } exec(){ } close(){ } };\\n';
        fs.writeFileSync(path.join(pkgDir, 'index.js'), broken);

        const log = [];
        const spawnImpl = (cmd, args, opts) => {
          const npmArgs = args && args.length > 1 && String(args[0]).endsWith('npm-cli.js') ? args.slice(1) : args;
          log.push({ cmd, npmArgs });
          // npm rebuild better-sqlite3 → fix the stub
          if (Array.isArray(args) && String(args[0]).endsWith('npm-cli.js') && npmArgs[0] === 'rebuild') {
            fs.writeFileSync(path.join(pkgDir, 'index.js'), fixed);
          }
          // Route probe calls to real spawnSync so the stub actually executes.
          if (Array.isArray(args) && args[0] === '-e') {
            return require('node:child_process').spawnSync(cmd, args, opts);
          }
          return { status: 0, stdout: '', stderr: '' };
        };
        install.ensureNativeModulesCompatible(repo, 'repo', { spawnSyncImpl: spawnImpl });
        const after = fs.readFileSync(path.join(pkgDir, 'index.js'), 'utf8');

        // 3) Failing always → throws with repo/node/ABI tail
        fs.writeFileSync(path.join(pkgDir, 'index.js'), broken);
        let thrown = null;
        try {
          install.ensureNativeModulesCompatible(repo, 'repo', {
            spawnSyncImpl: (cmd, args, opts) => {
              if (Array.isArray(args) && args[0] === '-e') {
                return require('node:child_process').spawnSync(cmd, args, opts);
              }
              return { status: 0, stdout: '', stderr: '' };
            },
          });
        } catch (err) {
          thrown = err.message;
        }
        writeResult({ calls, log, after, thrown });
      `,
    });
    assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(out.json.calls, 0, 'fake repo must not probe or spawn npm');
    assert.ok(out.json.log.length >= 2, 'rebuild then probe should run');
    const rebuildCall = out.json.log.find((c) => Array.isArray(c.npmArgs) && c.npmArgs[0] === 'rebuild');
    assert.deepEqual(rebuildCall.npmArgs, ['rebuild', 'better-sqlite3']);
    assert.match(out.json.after, /module\.exports = class/);
    assert.ok(out.json.thrown, 'persistent failure must throw');
    assert.match(out.json.thrown, /better-sqlite3/);
    assert.match(out.json.thrown, /ABI/);
    assert.match(out.json.thrown, /boom ABI/);
  });
});
