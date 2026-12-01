import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AccountLockError,
  resolveStateHome,
  validateAccountName,
  getProfileDir,
  getDiagnosticsDir,
  loadConfig,
  saveConfigAtomic,
  upsertAccount,
  listAccounts,
  useAccount,
  removeAccount,
  acquireAccountLock,
  withAccountLock,
} from '../scripts/lib/state-store.mjs';

test('resolveStateHome and validateAccountName block traversal and invalid names', () => {
  assert.equal(resolveStateHome({ GEMINI_WEB_MEDIA_HOME: '/tmp/custom-home' }), '/tmp/custom-home');
  assert.equal(
    resolveStateHome({ HOME: '/tmp/user-home' }),
    path.join('/tmp/user-home', '.gemini-web-media'),
  );
  assert.equal(validateAccountName('work-01.main'), 'work-01.main');
  for (const bad of ['', '../etc', 'a/b', '.hidden', '-lead', 'a b', 'x'.repeat(65), null, undefined]) {
    assert.throws(() => validateAccountName(bad), /account/i);
  }
});

test('getProfileDir and getDiagnosticsDir resolve safe subdirectories', () => {
  assert.equal(getProfileDir('/tmp/gwm', 'work'), path.join('/tmp/gwm', 'profiles', 'work'));
  assert.equal(getDiagnosticsDir('/tmp/gwm'), path.join('/tmp/gwm', 'diagnostics'));
  assert.throws(() => getProfileDir('/tmp/gwm', '../escape'), /account/i);
});

test('account lifecycle manages metadata, profile dirs, permissions, and active switching', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-state-'));
  try {
    await upsertAccount(home, 'personal', {
      label: 'Personal',
      emailHint: 'me@example.com',
      lastLoginAt: '2026-12-01T10:00:00Z',
      setActiveIfEmpty: true,
      password: 'should-never-be-saved',
      cookie: 'secret-cookie',
      token: 'secret-token',
    });
    await upsertAccount(home, 'work', {
      label: 'Work',
      emailHint: 'work@example.com',
      lastLoginAt: '2026-12-01T10:05:00Z',
      setActiveIfEmpty: true,
    });
    fs.mkdirSync(getProfileDir(home, 'personal'), { recursive: true });
    fs.mkdirSync(getProfileDir(home, 'work'), { recursive: true });

    const dirMode = fs.statSync(home).mode & 0o777;
    const cfgMode = fs.statSync(path.join(home, 'config.json')).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(cfgMode, 0o600);

    const listed = await listAccounts(home);
    assert.equal(listed.activeAccount, 'personal');
    assert.equal(listed.accounts.find((a) => a.account === 'personal').profileExists, true);

    const raw = JSON.stringify(await loadConfig(home));
    assert.equal(/cookie|token|password/i.test(raw), false);

    await useAccount(home, 'work');
    assert.equal((await loadConfig(home)).activeAccount, 'work');
    await assert.rejects(() => useAccount(home, 'missing'), /not found|unknown/i);

    const removed = await removeAccount(home, 'work');
    assert.equal(removed.removed, 'work');
    assert.equal(removed.activeAccount, 'personal');
    assert.equal(fs.existsSync(getProfileDir(home, 'work')), false);

    const removedLast = await removeAccount(home, 'personal');
    assert.equal(removedLast.activeAccount, null);
    await assert.rejects(() => removeAccount(home, 'personal'), /not found|unknown/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('saveConfigAtomic strips secret fields and enforces permissions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-atomic-'));
  try {
    fs.chmodSync(home, 0o755);
    await saveConfigAtomic(home, {
      version: 1,
      activeAccount: 'main',
      accounts: {
        main: {
          label: 'Main',
          emailHint: 'main@example.com',
          createdAt: '2026-12-01T09:00:00Z',
          lastLoginAt: null,
          cookie: 'leak',
          password: 'leak',
          token: 'leak',
        },
      },
    });
    assert.equal(fs.statSync(home).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
    const loaded = await loadConfig(home);
    assert.equal(/cookie|token|password/i.test(JSON.stringify(loaded)), false);
    assert.equal(loaded.accounts.main.label, 'Main');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('acquireAccountLock blocks active PID, recovers stale lock, and allows distinct accounts concurrently', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-lock-'));
  try {
    const lockA = await acquireAccountLock(home, 'acct-a', { command: 'generate', pid: process.pid });
    const lockB = await acquireAccountLock(home, 'acct-b', { command: 'generate', pid: process.pid });

    assert.equal(fs.statSync(lockA.lockPath).mode & 0o777, 0o600);

    await assert.rejects(
      () => acquireAccountLock(home, 'acct-a', { command: 'auth status', pid: process.pid }),
      AccountLockError,
    );

    await lockA.release();
    await lockA.release();
    await lockB.release();

    const stalePath = path.join(home, 'locks', 'acct-a.lock');
    fs.mkdirSync(path.dirname(stalePath), { recursive: true });
    fs.writeFileSync(stalePath, JSON.stringify({ pid: 99999999, command: 'crashed' }));

    const recovered = await acquireAccountLock(home, 'acct-a', { command: 'generate', pid: process.pid });
    await recovered.release();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('withAccountLock releases lock even when callback throws', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-with-lock-'));
  try {
    const value = await withAccountLock(home, 'acct-c', { command: 'test' }, async () => 42);
    assert.equal(value, 42);

    await assert.rejects(
      () =>
        withAccountLock(home, 'acct-c', { command: 'test' }, async () => {
          throw new Error('boom');
        }),
      /boom/,
    );

    const reacquired = await acquireAccountLock(home, 'acct-c', { command: 'after-throw' });
    await reacquired.release();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);

test('concurrent stale-lock recovery allows only one winner across processes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-stale-race-'));
  try {
    const stalePath = path.join(home, 'locks', 'race-acct.lock');
    fs.mkdirSync(path.dirname(stalePath), { recursive: true });
    fs.writeFileSync(stalePath, JSON.stringify({ pid: 99999999, command: 'crashed' }));

    const moduleUrl = new URL('../scripts/lib/state-store.mjs', import.meta.url).href;
    const workerScript = `
      import { acquireAccountLock, AccountLockError } from ${JSON.stringify(moduleUrl)};
      const home = process.env.TEST_HOME;
      try {
        const lock = await acquireAccountLock(home, 'race-acct', { command: 'race-worker' });
        await new Promise((r) => setTimeout(r, 250));
        await lock.release();
        process.stdout.write(JSON.stringify({ outcome: 'acquired', pid: process.pid }));
      } catch (err) {
        if (err instanceof AccountLockError) {
          process.stdout.write(JSON.stringify({ outcome: 'locked', pid: process.pid }));
        } else {
          process.stderr.write(String(err.stack || err));
          process.exit(1);
        }
      }
    `;

    const workers = Array.from({ length: 6 }, () =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], {
        env: { ...process.env, TEST_HOME: home },
      }),
    );

    const results = await Promise.all(workers);
    const parsed = results.map((r) => JSON.parse(r.stdout.trim()));
    const winners = parsed.filter((p) => p.outcome === 'acquired');
    const losers = parsed.filter((p) => p.outcome === 'locked');
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 5);

    const after = await acquireAccountLock(home, 'race-acct', { command: 'post-race' });
    await after.release();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('release() verifies inode and token ownership and never deletes a replaced lockfile', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-own-'));
  try {
    const lockA = await acquireAccountLock(home, 'acct-own', { command: 'first' });
    const lockDataA = JSON.parse(fs.readFileSync(lockA.lockPath, 'utf8'));
    assert.equal(typeof lockDataA.token, 'string');
    assert.ok(lockDataA.token.length > 0);

    // Simulate external replacement with a new inode & token
    fs.unlinkSync(lockA.lockPath);
    const lockB = await acquireAccountLock(home, 'acct-own', { command: 'second' });
    const lockDataB = JSON.parse(fs.readFileSync(lockB.lockPath, 'utf8'));

    // Stale release() from lockA must NOT delete lockB's file
    await lockA.release();
    assert.equal(fs.existsSync(lockB.lockPath), true);
    assert.equal(JSON.parse(fs.readFileSync(lockB.lockPath, 'utf8')).token, lockDataB.token);

    // Simulate in-place overwrite with a different token (same inode)
    fs.writeFileSync(lockB.lockPath, JSON.stringify({ pid: process.pid, token: 'foreign-token' }));
    await lockB.release();
    assert.equal(fs.existsSync(lockB.lockPath), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('concurrent upsertAccount across distinct accounts preserves all records', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-concurrent-cfg-'));
  try {
    const names = Array.from({ length: 8 }, (_, idx) => `acct-${idx}`);
    await Promise.all(
      names.map((name) =>
        upsertAccount(home, name, {
          label: `Label ${name}`,
          emailHint: `${name}@example.com`,
          setActiveIfEmpty: true,
        }),
      ),
    );

    const cfg = await loadConfig(home);
    assert.equal(Object.keys(cfg.accounts).length, 8);
    for (const name of names) {
      assert.equal(cfg.accounts[name]?.label, `Label ${name}`);
      assert.equal(cfg.accounts[name]?.emailHint, `${name}@example.com`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeAccount leaves profile dir and config intact if saveConfigAtomic fails', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-remove-fail-'));
  try {
    await upsertAccount(home, 'keep-me', { label: 'Keep Me', setActiveIfEmpty: true });
    const profileDir = getProfileDir(home, 'keep-me');
    fs.mkdirSync(profileDir, { recursive: true });
    const markerFile = path.join(profileDir, 'Preferences');
    fs.writeFileSync(markerFile, '{}');

    const renameMock = mock.method(fs, 'renameSync', () => {
      throw new Error('simulated disk full');
    });
    try {
      await assert.rejects(() => removeAccount(home, 'keep-me'), /simulated disk full/);
    } finally {
      renameMock.mock.restore();
    }

    assert.equal(fs.existsSync(profileDir), true);
    assert.equal(fs.existsSync(markerFile), true);
    const cfg = await loadConfig(home);
    assert.ok(cfg.accounts['keep-me']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('acquireAccountLock recovers aged 0-byte corrupt lockfile', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-corrupt-lock-'));
  try {
    const corruptPath = path.join(home, 'locks', 'acct-corrupt.lock');
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, '');
    const past = new Date(Date.now() - 1000);
    fs.utimesSync(corruptPath, past, past);

    const lock = await acquireAccountLock(home, 'acct-corrupt', { command: 'recover-corrupt' });
    await lock.release();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
