import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_DRIVER_LEASE_IDLE_MS,
  MIN_DRIVER_LEASE_IDLE_MS,
  DriverLeaseStorageError,
  createDriverLease,
  driverLeasePath,
  formatDriverLeaseRefusal,
  resolveDriverLeaseIdleMs,
} from '../scripts/lib/driver-lease.mjs';

const execFileAsync = promisify(execFile);

function makeHome(prefix = 'gwm-lease-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readLeaseFile(leasePath) {
  return JSON.parse(fs.readFileSync(leasePath, 'utf8'));
}

test('driver-lease: resolveDriverLeaseIdleMs honours the env override and its 5s floor', () => {
  assert.equal(DEFAULT_DRIVER_LEASE_IDLE_MS, 180000);
  assert.equal(MIN_DRIVER_LEASE_IDLE_MS, 5000);
  assert.equal(resolveDriverLeaseIdleMs({}), 180000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '60000' }), 60000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '5000' }), 5000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '4999' }), 180000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '60000.5' }), 180000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: 'abc' }), 180000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '' }), 180000);
  assert.equal(resolveDriverLeaseIdleMs({ GEMINI_CDP_LEASE_IDLE_MS: '300000' }), 300000);
});

test('driver-lease: driverLeasePath keys leases by resolved profile dir and cannot collide with account locks', () => {
  const home = '/tmp/gwm-home';
  const first = driverLeasePath(home, '/profiles/work');
  const second = driverLeasePath(home, '/profiles/personal');
  assert.notEqual(first, second);
  assert.equal(path.dirname(first), path.join(home, 'locks'));
  assert.match(path.basename(first), /^cdp-[0-9a-f]{16}\.lease$/);
  assert.equal(driverLeasePath(home, '/profiles/work/'), first);
  assert.equal(driverLeasePath(home, '/profiles/../profiles/work'), first);
  // Account names may not start with a dot, so `cdp-*.lease` never equals `<account>.lock`.
  assert.equal(path.basename(first).endsWith('.lock'), false);
});

test('driver-lease: acquire writes a private lease and a second manager is refused with holder details', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const clock = { now: Date.parse('2026-01-01T00:00:00.000Z') };
    const first = createDriverLease({
      stateHome: home,
      profileDir,
      account: 'personal',
      port: 9444,
      idleMs: 180000,
      cwd: '/work/first',
      pid: process.pid,
      now: () => clock.now,
    });
    const second = createDriverLease({
      stateHome: home,
      profileDir,
      account: 'personal',
      port: 9444,
      idleMs: 180000,
      cwd: '/work/second',
      pid: process.pid,
      now: () => clock.now,
    });

    assert.equal(first.inspect().status, 'missing');
    const acquired = await first.acquire();
    assert.equal(acquired.acquired, true);

    const locksDir = path.join(home, 'locks');
    assert.equal(fs.statSync(locksDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(first.leasePath).mode & 0o777, 0o600);

    const onDisk = readLeaseFile(first.leasePath);
    assert.equal(onDisk.pid, process.pid);
    assert.equal(onDisk.token, first.token);
    assert.equal(onDisk.account, 'personal');
    assert.equal(onDisk.profileDir, profileDir);
    assert.equal(onDisk.cwd, '/work/first');
    assert.equal(onDisk.port, 9444);
    assert.equal(onDisk.idleMs, 180000);
    assert.equal(onDisk.acquiredAt, '2026-01-01T00:00:00.000Z');
    assert.equal(onDisk.lastActivityAt, '2026-01-01T00:00:00.000Z');
    for (const secretField of ['cookie', 'secret']) {
      assert.equal(Object.hasOwn(onDisk, secretField), false);
    }

    const refused = await second.acquire();
    assert.equal(refused.acquired, false);
    assert.equal(refused.holder.account, 'personal');
    assert.equal(refused.holder.pid, process.pid);
    assert.equal(refused.holder.cwd, '/work/first');
    assert.equal(refused.holder.secondsSinceActivity, 0);
    assert.equal(refused.holder.secondsUntilExpiry, 180);
    assert.equal(first.inspect().heldByUs, true);
    assert.equal(second.inspect().heldByUs, false);

    const text = formatDriverLeaseRefusal(refused.holder);
    assert.match(text, /"personal"/);
    assert.match(text, new RegExp(`PID ${process.pid}`));
    assert.match(text, /\/work\/first/);
    assert.match(text, /0s ago/);
    assert.match(text, /180s/);
    assert.match(text, /no browser action/i);
    assert.match(text, /recover --chat-url/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: refresh renews activity and idle expiry lets another manager take over', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const clock = { now: Date.parse('2026-01-01T00:00:00.000Z') };
    const now = () => clock.now;
    const first = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 10000,
      account: 'personal',
      cwd: '/work/first',
      now,
    });
    const second = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 10000,
      account: 'personal',
      cwd: '/work/second',
      now,
    });

    await first.acquire();
    clock.now += 5000;
    const refreshed = await first.refresh();
    assert.equal(refreshed.refreshed, true);
    assert.equal(readLeaseFile(first.leasePath).lastActivityAt, '2026-01-01T00:00:05.000Z');

    // Still inside the idle window: the second manager is refused.
    clock.now += 9000;
    const stillHeld = await second.acquire();
    assert.equal(stillHeld.acquired, false);
    assert.equal(stillHeld.holder.secondsSinceActivity, 9);
    assert.equal(stillHeld.holder.secondsUntilExpiry, 1);

    // Past the idle window recorded in the lease: takeover succeeds.
    clock.now += 2000;
    const taken = await second.acquire();
    assert.equal(taken.acquired, true);
    assert.equal(readLeaseFile(first.leasePath).token, second.token);

    // The old holder can neither renew nor release the new holder's lease.
    assert.equal((await first.refresh()).refreshed, false);
    assert.equal((await first.release()).released, false);
    assert.equal(readLeaseFile(first.leasePath).token, second.token);
    assert.equal(second.inspect().heldByUs, true);

    const released = await second.release();
    assert.equal(released.released, true);
    assert.equal(fs.existsSync(second.leasePath), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: a dead holder PID is stale even when its idle window has not passed', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const deadPid = 99999999;
    const crashed = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
      cwd: '/work/crashed',
      pid: deadPid,
    });
    await crashed.acquire();
    assert.equal(crashed.inspect().status, 'stale');
    assert.equal(crashed.inspect().staleReason, 'dead-pid');

    const next = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
      cwd: '/work/next',
    });
    const acquired = await next.acquire();
    assert.equal(acquired.acquired, true);
    assert.equal(readLeaseFile(next.leasePath).pid, process.pid);

    // An injected liveness probe decides staleness in tests.
    const injected = createDriverLease({
      stateHome: home,
      profileDir: path.join(home, 'profiles', 'injected'),
      idleMs: 180000,
      isPidAlive: () => false,
    });
    await injected.acquire();
    assert.equal(injected.inspect().status, 'stale');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: a corrupt lease file is taken over instead of blocking forever', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const leasePath = driverLeasePath(home, profileDir);
    fs.mkdirSync(path.dirname(leasePath), { recursive: true });

    for (const corrupt of ['', 'not json at all', '{}', '{"pid":"nope"}', '{"pid":123}']) {
      fs.writeFileSync(leasePath, corrupt);
      const manager = createDriverLease({
        stateHome: home,
        profileDir,
        idleMs: 180000,
        account: 'personal',
      });
      assert.equal(manager.inspect().status, 'corrupt');
      const startedAt = Date.now();
      const acquired = await manager.acquire();
      assert.equal(acquired.acquired, true);
      assert.ok(Date.now() - startedAt < 3000, 'corrupt takeover must not block');
      assert.equal(readLeaseFile(leasePath).token, manager.token);
      await manager.release();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: release only removes a lease whose on-disk token is still ours', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const first = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
      cwd: '/work/first',
    });
    await first.acquire();
    const payload = readLeaseFile(first.leasePath);

    // Same file, different token: another writer replaced the lease in place.
    fs.writeFileSync(first.leasePath, JSON.stringify({ ...payload, token: 'other-token' }));
    assert.equal((await first.release()).released, false);
    assert.equal(fs.existsSync(first.leasePath), true);
    assert.equal(readLeaseFile(first.leasePath).token, 'other-token');

    // A manager whose token is the on-disk one may release it.
    const impostor = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
      token: 'other-token',
    });
    const released = await impostor.release();
    assert.equal(released.released, true);
    assert.equal(fs.existsSync(first.leasePath), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: an unusable lease directory fails closed with a storage error', async () => {
  const home = makeHome();
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    fs.writeFileSync(path.join(home, 'locks'), 'not a directory');

    const blocked = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
    });
    await assert.rejects(() => blocked.acquire(), DriverLeaseStorageError);
    await assert.rejects(() => blocked.refresh(), DriverLeaseStorageError);

    fs.rmSync(path.join(home, 'locks'));

    // A directory squatting on the lease path is unreadable as a lease.
    const leasePath = driverLeasePath(home, profileDir);
    fs.mkdirSync(leasePath, { recursive: true });
    const squatted = createDriverLease({
      stateHome: home,
      profileDir,
      idleMs: 180000,
      account: 'personal',
    });
    await assert.rejects(() => squatted.acquire(), DriverLeaseStorageError);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('driver-lease: concurrent processes yield exactly one winner for missing and stale leases', async () => {
  const home = makeHome('gwm-lease-race-');
  try {
    const moduleUrl = new URL('../scripts/lib/driver-lease.mjs', import.meta.url).href;
    const workerScript = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { createDriverLease } from ${JSON.stringify(moduleUrl)};
      const readyDir = process.env.TEST_READY_DIR;
      const workerCount = Number(process.env.TEST_WORKERS);
      fs.writeFileSync(path.join(readyDir, String(process.pid)), '');
      const barrierDeadline = Date.now() + 5000;
      while (fs.readdirSync(readyDir).length < workerCount && Date.now() < barrierDeadline) {
        await delay(5);
      }
      await delay(20);
      const lease = createDriverLease({
        stateHome: process.env.TEST_HOME,
        profileDir: process.env.TEST_PROFILE,
        account: 'personal',
        port: 9444,
        cwd: '/race/worker',
        pid: process.pid,
      });
      try {
        const result = await lease.acquire();
        if (!result.acquired) {
          process.stdout.write(JSON.stringify({ outcome: 'held' }));
        } else {
          await new Promise((resolve) => setTimeout(resolve, 400));
          await lease.release();
          process.stdout.write(JSON.stringify({ outcome: 'acquired' }));
        }
      } catch (err) {
        process.stderr.write(String(err?.stack || err));
        process.exit(1);
      }
    `;

    const workerCount = 4;
    const rounds = 3;
    for (const scenario of ['missing', 'stale']) {
      for (let round = 0; round < rounds; round += 1) {
        const profileDir = path.join(home, 'profiles', `${scenario}-${round}`);
        if (scenario === 'stale') {
          const stalePath = driverLeasePath(home, profileDir);
          fs.mkdirSync(path.dirname(stalePath), { recursive: true });
          fs.writeFileSync(
            stalePath,
            JSON.stringify({
              pid: 99999999,
              token: 'crashed-holder',
              account: 'personal',
              profileDir,
              cwd: '/race/crashed',
              port: 9444,
              acquiredAt: '2020-01-01T00:00:00.000Z',
              lastActivityAt: '2020-01-01T00:00:00.000Z',
              idleMs: 1000,
            }),
          );
        }

        const readyDir = path.join(home, 'race-ready', `${scenario}-${round}`);
        fs.mkdirSync(readyDir, { recursive: true });
        const results = await Promise.all(
          Array.from({ length: workerCount }, () =>
            execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], {
              env: {
                ...process.env,
                TEST_HOME: home,
                TEST_PROFILE: profileDir,
                TEST_READY_DIR: readyDir,
                TEST_WORKERS: String(workerCount),
              },
            }),
          ),
        );
        const parsed = results.map((result) => JSON.parse(result.stdout.trim()));
        const winners = parsed.filter((entry) => entry.outcome === 'acquired');
        const losers = parsed.filter((entry) => entry.outcome === 'held');
        assert.equal(
          winners.length,
          1,
          `${scenario} round ${round}: expected exactly one winner, got ${winners.length}`,
        );
        assert.equal(losers.length, workerCount - 1);
        assert.equal(fs.existsSync(driverLeasePath(home, profileDir)), false);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
