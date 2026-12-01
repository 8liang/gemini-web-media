import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACCOUNT_NAME_RE } from './constants.mjs';

const STATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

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
 * Create or update an account metadata record using an explicit non-secret allowlist.
 */
export async function upsertAccount(homeDir, account, patch = {}) {
  const valid = validateAccountName(account);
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
  const config = await loadConfig(homeDir);
  if (!Object.hasOwn(config.accounts, valid)) {
    throw new Error(`Account not found: ${valid}`);
  }
  config.activeAccount = valid;
  await saveConfigAtomic(homeDir, config);
  return config;
}

/**
 * Remove an account from `config.json`, delete its profile directory, and update `activeAccount`.
 */
export async function removeAccount(homeDir, account) {
  const valid = validateAccountName(account);
  const config = await loadConfig(homeDir);
  if (!Object.hasOwn(config.accounts, valid)) {
    throw new Error(`Account not found: ${valid}`);
  }

  delete config.accounts[valid];
  fs.rmSync(getProfileDir(homeDir, valid), { recursive: true, force: true });

  if (config.activeAccount === valid) {
    const remaining = Object.keys(config.accounts);
    config.activeAccount = remaining.length > 0 ? remaining[0] : null;
  }

  await saveConfigAtomic(homeDir, config);
  return {
    removed: valid,
    activeAccount: config.activeAccount,
  };
}

function isPidAlive(pid) {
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

function readLockMetadata(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return { missing: false, data: JSON.parse(raw) };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { missing: true, data: null };
    }
    return { missing: false, data: null };
  }
}

/**
 * Acquire an exclusive per-account lockfile (`wx`) with one-shot stale PID lock recovery.
 */
export async function acquireAccountLock(homeDir, account, meta = {}) {
  const valid = validateAccountName(account);
  ensurePrivateDir(homeDir);
  const locksDir = path.join(homeDir, 'locks');
  ensurePrivateDir(locksDir);

  const lockPath = path.join(locksDir, `${valid}.lock`);
  const payload = {
    pid: Number.isInteger(meta?.pid) && meta.pid > 0 ? meta.pid : process.pid,
    command: typeof meta?.command === 'string' ? meta.command : 'unknown',
    account: valid,
    acquiredAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', PRIVATE_FILE_MODE);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(lockPath, PRIVATE_FILE_MODE);

      let released = false;
      return {
        lockPath,
        release: async () => {
          if (released) {
            return;
          }
          released = true;
          try {
            fs.unlinkSync(lockPath);
          } catch (err) {
            if (err.code !== 'ENOENT') {
              throw err;
            }
          }
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }

      const existing = readLockMetadata(lockPath);
      if (existing.missing) {
        continue;
      }

      const existingPid = existing.data?.pid;
      if (Number.isInteger(existingPid) && existingPid > 0 && !isPidAlive(existingPid)) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') {
            throw unlinkErr;
          }
        }
        continue;
      }

      const holder = existingPid ? `PID ${existingPid}` : 'another process';
      const cmd = existing.data?.command ? ` (${existing.data.command})` : '';
      throw new AccountLockError(`Account "${valid}" is currently locked by ${holder}${cmd}`, {
        account: valid,
        pid: Number.isInteger(existingPid) ? existingPid : null,
        lockPath,
      });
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
