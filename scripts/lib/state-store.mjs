import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ACCOUNT_NAME_RE } from './constants.mjs';

const STATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_MAX_ATTEMPTS = 10;
const CORRUPT_LOCK_GRACE_MS = 200;
const CLEANUP_STALE_MS = 5000;
const CONFIG_LOCK_TIMEOUT_MS = 5000;
const CONFIG_LOCK_POLL_MS = 15;

const configQueueTail = new Map();

/**
 * Error thrown when an account mutex lock is held by a live process or cannot be acquired.
 */
export class AccountLockError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'AccountLockError';
    this.account = details.account ?? null;
    this.pid = details.pid ?? null;
    this.lockPath = details.lockPath ?? null;
  }
}

/**
 * Resolve the user-owned state home directory (`GEMINI_WEB_MEDIA_HOME` or `~/.gemini-web-media`).
 */
export function resolveStateHome(env = process.env) {
  const override = env?.GEMINI_WEB_MEDIA_HOME;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  const baseHome = env?.HOME || env?.USERPROFILE || os.homedir();
  return path.join(baseHome, '.gemini-web-media');
}

/**
 * Validate an account alias against `ACCOUNT_NAME_RE` to block path traversal and invalid characters.
 */
export function validateAccountName(name) {
  if (typeof name !== 'string' || !ACCOUNT_NAME_RE.test(name)) {
    throw new Error(`Invalid account name: ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Return the isolated Chrome `userDataDir` path for a validated account.
 */
export function getProfileDir(homeDir, account) {
  const valid = validateAccountName(account);
  return path.join(homeDir, 'profiles', valid);
}

/**
 * Return the diagnostics directory path under the state home.
 */
export function getDiagnosticsDir(homeDir) {
  return path.join(homeDir, 'diagnostics');
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: STATE_DIR_MODE });
  fs.chmodSync(dirPath, STATE_DIR_MODE);
}

function sanitizeAccountRecord(record, fallbackCreatedAt = null) {
  return {
    label: typeof record?.label === 'string' ? record.label : null,
    emailHint: typeof record?.emailHint === 'string' ? record.emailHint : null,
    createdAt: typeof record?.createdAt === 'string' ? record.createdAt : fallbackCreatedAt,
    lastLoginAt: typeof record?.lastLoginAt === 'string' ? record.lastLoginAt : null,
  };
}

function normalizeConfig(rawConfig) {
  const accounts = {};
  const rawAccounts = rawConfig?.accounts;
  if (rawAccounts && typeof rawAccounts === 'object' && !Array.isArray(rawAccounts)) {
    for (const [name, record] of Object.entries(rawAccounts)) {
      if (ACCOUNT_NAME_RE.test(name) && record && typeof record === 'object') {
        accounts[name] = sanitizeAccountRecord(record);
      }
    }
  }

  return {
    version: 1,
    activeAccount: typeof rawConfig?.activeAccount === 'string' ? rawConfig.activeAccount : null,
    accounts,
  };
}

/**
 * Load account registry config from `config.json`, returning defaults when absent.
 */
export async function loadConfig(homeDir) {
  const configPath = path.join(homeDir, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { version: 1, activeAccount: null, accounts: {} };
    }
    throw err;
  }

  const parsed = JSON.parse(raw);
  return normalizeConfig(parsed);
}

/**
 * Persist sanitized account metadata atomically with `0700` home dir and `0600` file permissions.
 */
export async function saveConfigAtomic(homeDir, config) {
  ensurePrivateDir(homeDir);
  const sanitized = normalizeConfig(config);
  const configPath = path.join(homeDir, 'config.json');
  const tmpPath = path.join(
    homeDir,
    `.config.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: 'utf8',
      mode: PRIVATE_FILE_MODE,
    });
    fs.chmodSync(tmpPath, PRIVATE_FILE_MODE);
    fs.renameSync(tmpPath, configPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}

/**
 * Reused by the driver lease so stale-lock detection has one implementation.
 */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') {
      return false;
    }
    // EPERM or other non-ESRCH errors indicate the process still exists or cannot be proved dead.
    return true;
  }
}

export function createExclusiveLockFile(lockPath, payload) {
  const fd = fs.openSync(lockPath, 'wx', PRIVATE_FILE_MODE);
  let closed = false;
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    const stat = fs.fstatSync(fd);
    fs.closeSync(fd);
    closed = true;
    return {
      dev: stat.dev,
      ino: stat.ino,
      token: payload.token,
    };
  } catch (err) {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during rollback.
      }
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort cleanup if initializing the newly created lockfile failed.
    }
    throw err;
  }
}

export function releaseVerifiedLockFile(lockPath, ownership) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stat.dev !== ownership.dev || stat.ino !== ownership.ino) {
    return;
  }

  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  if (parsed?.token !== ownership.token) {
    return;
  }

  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }
}

export function inspectLockFile(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'corrupt',
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      data: null,
    };
  }

  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }

  const pid = data?.pid;
  if (Number.isInteger(pid) && pid > 0) {
    if (isPidAlive(pid)) {
      return {
        status: 'live',
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        pid,
        data,
      };
    }
    return {
      status: 'stale',
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      pid,
      data,
    };
  }

  return {
    status: 'corrupt',
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    data,
  };
}

/**
 * Serialize stale/corrupt lockfile eviction under a short-lived `.cleanup` guard lock
 * so two concurrent recoverers can never unlink a newly acquired live lockfile.
 */
async function cleanupStaleLockSerialized(lockPath, expected) {
  const cleanupPath = `${lockPath}.cleanup`;
  const cleanupPayload = {
    pid: process.pid,
    token: crypto.randomUUID(),
    target: path.basename(lockPath),
    acquiredAt: new Date().toISOString(),
  };

  let cleanupOwnership = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      cleanupOwnership = createExclusiveLockFile(cleanupPath, cleanupPayload);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }

      const guardState = inspectLockFile(cleanupPath);
      if (guardState.status === 'missing') {
        continue;
      }

      const ageMs = Date.now() - guardState.mtimeMs;
      const guardStale =
        guardState.status === 'stale' ||
        (guardState.status === 'corrupt' && ageMs >= CORRUPT_LOCK_GRACE_MS) ||
        ageMs >= CLEANUP_STALE_MS;

      if (guardStale) {
        try {
          const currentStat = fs.lstatSync(cleanupPath);
          if (currentStat.dev === guardState.dev && currentStat.ino === guardState.ino) {
            fs.unlinkSync(cleanupPath);
          }
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') {
            throw unlinkErr;
          }
        }
        continue;
      }

      await delay(15);
      return { cleaned: false, contended: true };
    }
  }

  if (!cleanupOwnership) {
    return { cleaned: false, contended: true };
  }

  try {
    const current = inspectLockFile(lockPath);
    if (current.status === 'missing') {
      return { cleaned: true, contended: false };
    }
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      return { cleaned: false, contended: false };
    }
    if (current.status === 'live') {
      return { cleaned: false, contended: false };
    }

    const canCleanStale = current.status === 'stale';
    const canCleanCorrupt =
      current.status === 'corrupt' && Date.now() - current.mtimeMs >= CORRUPT_LOCK_GRACE_MS;

    if (!canCleanStale && !canCleanCorrupt) {
      return { cleaned: false, contended: false };
    }
    if ((current.data?.token ?? null) !== (expected.data?.token ?? null)) {
      return { cleaned: false, contended: false };
    }

    try {
      fs.unlinkSync(lockPath);
    } catch (unlinkErr) {
      if (unlinkErr.code !== 'ENOENT') {
        throw unlinkErr;
      }
    }
    return { cleaned: true, contended: false };
  } finally {
    releaseVerifiedLockFile(cleanupPath, cleanupOwnership);
  }
}

async function withInProcessConfigQueue(homeDir, fn) {
  const key = path.resolve(homeDir);
  const prev = configQueueTail.get(key) ?? Promise.resolve();
  let releaseSelf;
  const next = new Promise((resolve) => {
    releaseSelf = resolve;
  });
  const tail = prev.then(() => next);
  configQueueTail.set(key, tail);

  await prev;
  try {
    return await fn();
  } finally {
    releaseSelf();
    if (configQueueTail.get(key) === tail) {
      configQueueTail.delete(key);
    }
  }
}

/**
 * Serialize `config.json` read-modify-write operations both in-process and across OS processes.
 * Uses `locks/.config.lock` (leading dot never collides with `ACCOUNT_NAME_RE` account locks).
 */
async function withConfigLock(homeDir, fn) {
  return withInProcessConfigQueue(homeDir, async () => {
    ensurePrivateDir(homeDir);
    const locksDir = path.join(homeDir, 'locks');
    ensurePrivateDir(locksDir);
    const configLockPath = path.join(locksDir, '.config.lock');
    const deadline = Date.now() + CONFIG_LOCK_TIMEOUT_MS;

    let ownership = null;
    while (!ownership) {
      const payload = {
        pid: process.pid,
        token: crypto.randomUUID(),
        command: 'config',
        acquiredAt: new Date().toISOString(),
      };
      try {
        ownership = createExclusiveLockFile(configLockPath, payload);
      } catch (err) {
        if (err.code !== 'EEXIST') {
          throw err;
        }

        const current = inspectLockFile(configLockPath);
        if (current.status === 'missing') {
          continue;
        }
        if (
          current.status === 'stale' ||
          (current.status === 'corrupt' && Date.now() - current.mtimeMs >= CORRUPT_LOCK_GRACE_MS)
        ) {
          await cleanupStaleLockSerialized(configLockPath, current);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for config lock: ${configLockPath}`);
        }
        await delay(CONFIG_LOCK_POLL_MS);
      }
    }

    try {
      return await fn();
    } finally {
      releaseVerifiedLockFile(configLockPath, ownership);
    }
  });
}

/**
 * Create or update an account metadata record using an explicit non-secret allowlist.
 */
export async function upsertAccount(homeDir, account, patch = {}) {
  const valid = validateAccountName(account);
  return withConfigLock(homeDir, async () => {
    const config = await loadConfig(homeDir);
    const existing = config.accounts[valid];
    const nowIso = new Date().toISOString();

    config.accounts[valid] = sanitizeAccountRecord(
      {
        label: patch.label !== undefined ? patch.label : existing?.label,
        emailHint: patch.emailHint !== undefined ? patch.emailHint : existing?.emailHint,
        createdAt: existing?.createdAt ?? nowIso,
        lastLoginAt: patch.lastLoginAt !== undefined ? patch.lastLoginAt : existing?.lastLoginAt,
      },
      nowIso,
    );

    if (patch.setActiveIfEmpty && !config.activeAccount) {
      config.activeAccount = valid;
    }

    await saveConfigAtomic(homeDir, config);
    return config;
  });
}

/**
 * List configured accounts along with active status and profile directory existence.
 */
export async function listAccounts(homeDir) {
  const config = await loadConfig(homeDir);
  const accounts = Object.entries(config.accounts).map(([account, meta]) => {
    const profileDir = getProfileDir(homeDir, account);
    return {
      account,
      active: config.activeAccount === account,
      label: meta.label ?? null,
      emailHint: meta.emailHint ?? null,
      createdAt: meta.createdAt ?? null,
      lastLoginAt: meta.lastLoginAt ?? null,
      profileDir,
      profileExists: fs.existsSync(profileDir),
    };
  });

  return {
    activeAccount: config.activeAccount,
    accounts,
  };
}

/**
 * Switch the active account to an existing configured account.
 */
export async function useAccount(homeDir, account) {
  const valid = validateAccountName(account);
  return withConfigLock(homeDir, async () => {
    const config = await loadConfig(homeDir);
    if (!Object.hasOwn(config.accounts, valid)) {
      throw new Error(`Account not found: ${valid}`);
    }
    config.activeAccount = valid;
    await saveConfigAtomic(homeDir, config);
    return config;
  });
}

/**
 * Remove an account from `config.json`, update `activeAccount`, and then delete its profile directory.
 */
export async function removeAccount(homeDir, account) {
  const valid = validateAccountName(account);
  const result = await withConfigLock(homeDir, async () => {
    const config = await loadConfig(homeDir);
    if (!Object.hasOwn(config.accounts, valid)) {
      throw new Error(`Account not found: ${valid}`);
    }

    delete config.accounts[valid];

    if (config.activeAccount === valid) {
      const remaining = Object.keys(config.accounts);
      config.activeAccount = remaining.length > 0 ? remaining[0] : null;
    }

    await saveConfigAtomic(homeDir, config);
    return {
      removed: valid,
      activeAccount: config.activeAccount,
    };
  });

  fs.rmSync(getProfileDir(homeDir, valid), { recursive: true, force: true });
  return result;
}

/**
 * Acquire an exclusive per-account lockfile (`wx`) with serialized stale PID recovery
 * and ownership-verified `release()`.
 */
export async function acquireAccountLock(homeDir, account, meta = {}) {
  const valid = validateAccountName(account);
  ensurePrivateDir(homeDir);
  const locksDir = path.join(homeDir, 'locks');
  ensurePrivateDir(locksDir);

  const lockPath = path.join(locksDir, `${valid}.lock`);
  const payload = {
    pid: Number.isInteger(meta?.pid) && meta.pid > 0 ? meta.pid : process.pid,
    token: crypto.randomUUID(),
    command: typeof meta?.command === 'string' ? meta.command : 'unknown',
    account: valid,
    acquiredAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const ownership = createExclusiveLockFile(lockPath, payload);
      let released = false;
      return {
        lockPath,
        release: async () => {
          if (released) {
            return;
          }
          released = true;
          releaseVerifiedLockFile(lockPath, ownership);
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }

      const existing = inspectLockFile(lockPath);
      if (existing.status === 'missing') {
        continue;
      }

      if (existing.status === 'live') {
        const cmd = existing.data?.command ? ` (${existing.data.command})` : '';
        throw new AccountLockError(
          `Account "${valid}" is currently locked by PID ${existing.pid}${cmd}`,
          {
            account: valid,
            pid: existing.pid,
            lockPath,
          },
        );
      }

      if (existing.status === 'corrupt' && Date.now() - existing.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
        if (attempt < LOCK_MAX_ATTEMPTS - 1) {
          await delay(50);
          continue;
        }
        throw new AccountLockError(
          `Account "${valid}" is currently locked by another process`,
          {
            account: valid,
            pid: null,
            lockPath,
          },
        );
      }

      await cleanupStaleLockSerialized(lockPath, existing);
    }
  }

  throw new AccountLockError(`Failed to acquire lock for account "${valid}" after stale-lock retry`, {
    account: valid,
    pid: null,
    lockPath,
  });
}

/**
 * Run `fn` while holding the exclusive per-account lock, always releasing on completion or error.
 */
export async function withAccountLock(homeDir, account, meta, fn) {
  let resolvedMeta = meta;
  let callback = fn;
  if (typeof meta === 'function' && fn === undefined) {
    callback = meta;
    resolvedMeta = {};
  }

  const lock = await acquireAccountLock(homeDir, account, resolvedMeta);
  try {
    return await callback(lock);
  } finally {
    await lock.release();
  }
}
