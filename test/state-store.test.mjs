import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
