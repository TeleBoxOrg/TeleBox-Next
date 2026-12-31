'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wrapperPath = path.join(__dirname, 'run-tsx.cjs');

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('run-tsx forwards SIGTERM to child process for graceful shutdown', { timeout: 20000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tsx-sigterm-'));
  const entry = path.join(tmpDir, 'child.ts');
  const marker = path.join(tmpDir, 'sigterm.marker');
  fs.writeFileSync(entry, [
    "import * as fs from 'node:fs';",
    "const marker = process.argv[2];",
    "process.on('SIGTERM', () => { fs.writeFileSync(marker, '1'); process.exit(0); });",
    "setInterval(() => {}, 1000);",
    "process.stdout.write('ready ' + process.pid + '\\n');",
    '',
  ].join('\n'));

  let childPid = null;
  let wrapperProc = null;
  try {
    wrapperProc = spawn(process.execPath, [wrapperPath, entry, marker], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TB_LOCALSTORAGE_FILE: path.join(tmpDir, 'localstorage.json'),
      },
    });

    let output = '';
    wrapperProc.stdout.on('data', (chunk) => { output += chunk.toString(); });
    wrapperProc.stderr.on('data', (chunk) => { output += chunk.toString(); });

    const wrapperExit = new Promise((resolve) => {
      wrapperProc.on('exit', (code, signal) => resolve({ code, signal }));
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ready. Output:\n${output}`)), 15000);
      const check = () => {
        const m = output.match(/ready (\d+)/);
        if (m) {
          clearTimeout(timer);
          childPid = Number(m[1]);
          resolve();
        }
      };
      wrapperProc.stdout.on('data', check);
      wrapperProc.stderr.on('data', check);
      wrapperProc.on('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Wrapper exited early (${code}, ${signal}). Output:\n${output}`));
      });
    });

    wrapperProc.kill('SIGTERM');
    const result = await Promise.race([
      wrapperExit,
      new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);

    assert.ok(result !== null, `Wrapper did not exit within 8s after SIGTERM. Output:\n${output}`);
    assert.ok(fs.existsSync(marker), `Child did not handle SIGTERM gracefully (marker missing). Wrapper exit: ${JSON.stringify(result)}`);
  } finally {
    if (childPid && isAlive(childPid)) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    if (wrapperProc && wrapperProc.exitCode === null && wrapperProc.signalCode === null) {
      try { wrapperProc.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('run-tsx passes through child exit code', { timeout: 20000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tsx-exit-'));
  const entry = path.join(tmpDir, 'exit7.ts');
  fs.writeFileSync(entry, 'process.exit(7);\n');
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [wrapperPath, entry], {
        cwd: path.join(__dirname, '..'),
        stdio: ['ignore', 'inherit', 'inherit'],
        env: {
          ...process.env,
          TB_LOCALSTORAGE_FILE: path.join(tmpDir, 'localstorage.json'),
        },
      });
      child.on('error', reject);
      child.on('exit', (exitCode) => resolve(exitCode));
    });
    assert.equal(code, 7);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
