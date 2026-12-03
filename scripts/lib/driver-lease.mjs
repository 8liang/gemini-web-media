import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createExclusiveLockFile,
  inspectLockFile,
  isPidAlive as defaultIsPidAlive,
  releaseVerifiedLockFile,
} from './state-store.mjs';

// The driver lease is separate from the CLI's `<account>.lock`: it only limits which
// agent session may drive an account's Chrome, and it is taken lazily on the first
// tools/call so idle wrappers never block each other at mount time.
export const DEFAULT_DRIVER_LEASE_IDLE_MS = 180_000;
export const MIN_DRIVER_LEASE_IDLE_MS = 5_000;

const LOCK_DIR_MODE = 0o700;
const LEASE_FILE_MODE = 0o600;
const CORRUPT_LEASE_GRACE_MS = 200;
const GUARD_STALE_MS = 5_000;
const GUARD_TIMEOUT_MS = 5_000;
const GUARD_POLL_MS = 15;

/**
 * Raised when the lease directory or lease file cannot be read or written.
 * Callers must fail closed: refuse browser actions instead of guessing ownership.
 */
export class DriverLeaseStorageError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DriverLeaseStorageError';
    this.leasePath = details.leasePath ?? null;
    this.cause = details.cause;
  }
}

/**
 * Idle timeout for a driver lease. Env overrides below 5s are ignored so a typo
 * cannot reduce the lease to a race-prone few milliseconds.
 */
export function resolveDriverLeaseIdleMs(env = process.env) {
  const raw = Number(env?.GEMINI_CDP_LEASE_IDLE_MS);
  return Number.isInteger(raw) && raw >= MIN_DRIVER_LEASE_IDLE_MS
    ? raw
    : DEFAULT_DRIVER_LEASE_IDLE_MS;
}

/**
 * Lease path keyed by the resolved profile directory (`cdp-<sha256 prefix>.lease`).
 * A leading `cdp-` plus the `.lease` suffix can never equal the CLI's `<account>.lock`.
 */
export function driverLeasePath(stateHome, profileDir) {
  const resolvedProfile = path.resolve(String(profileDir));
  const digest = crypto.createHash('sha256').update(resolvedProfile).digest('hex').slice(0, 16);
  return path.join(path.resolve(String(stateHome)), 'locks', `cdp-${digest}.lease`);
}

/**
 * Human-readable refusal returned to an MCP client whose tools/call lost the lease.
 */
export function formatDriverLeaseRefusal(holder = {}) {
  const account = holder.account || 'unknown';
  const pid = holder.pid ?? 'unknown';
  const cwd = holder.cwd || 'unknown';
  const secondsSinceActivity = Math.max(0, Math.floor(Number(holder.secondsSinceActivity) || 0));
  const secondsUntilExpiry = Math.max(0, Math.ceil(Number(holder.secondsUntilExpiry) || 0));
  return (
    `The Gemini browser for account "${account}" is currently driven by another agent session ` +
    `(PID ${pid}, working directory "${cwd}"). That session was last active ${secondsSinceActivity}s ago; ` +
    `if it stays idle, its driver lease expires after ${secondsUntilExpiry}s more. ` +
    'This request performed no browser action. Wait a few seconds and retry, or ask the user which ' +
    'session should drive the browser. To fetch media that is already finished without the driver lease, run: ' +
    'node scripts/gemini-web-media.mjs recover --chat-url <url> --target <image|video|music>'
  );
}

function safeCwd() {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

function normalizeIdleMs(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_DRIVER_LEASE_IDLE_MS;
}

function writeLeaseFileAtomic(leasePath, payload) {
  const tmpPath = `${leasePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: LEASE_FILE_MODE,
    });
    fs.chmodSync(tmpPath, LEASE_FILE_MODE);
    fs.renameSync(tmpPath, leasePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of the temp file.
      }
    }
  }
}

/**
 * A lazy, file-backed lease limiting one driving session per Chrome profile.
 *
 * All mutations run under a short-lived `<lease>.guard` lock (same `wx` + verified-unlink
 * primitives as account locks), so acquire and stale takeover are atomic across processes,
 * and a refresh by an old holder can never overwrite a newer holder's lease.
 */
export function createDriverLease(options = {}) {
  const {
    stateHome,
    profileDir,
    account = null,
    port = null,
    idleMs: rawIdleMs = DEFAULT_DRIVER_LEASE_IDLE_MS,
    pid = process.pid,
    cwd = safeCwd(),
    token = crypto.randomUUID(),
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
  } = options;

  if (typeof stateHome !== 'string' || stateHome.trim() === '') {
    throw new TypeError('createDriverLease requires a non-empty stateHome');
  }
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    throw new TypeError('createDriverLease requires a non-empty profileDir');
  }

  const resolvedProfileDir = path.resolve(profileDir.trim());
  const resolvedStateHome = path.resolve(stateHome.trim());
  const idleMs = normalizeIdleMs(rawIdleMs);
  const leasePath = driverLeasePath(resolvedStateHome, resolvedProfileDir);
  const locksDir = path.dirname(leasePath);
  const guardPath = `${leasePath}.guard`;
  let acquiredAtIso = null;

  function storageError(message, cause) {
    return new DriverLeaseStorageError(`${message} (${cause?.code || cause?.message || cause})`, {
      leasePath,
      cause,
    });
  }

  function ensureLeaseDir() {
    try {
      fs.mkdirSync(locksDir, { recursive: true, mode: LOCK_DIR_MODE });
      fs.chmodSync(locksDir, LOCK_DIR_MODE);
    } catch (err) {
      throw storageError(`Driver lease directory "${locksDir}" is not usable`, err);
    }
  }

  /**
   * Read and evaluate the lease without mutating anything. `status` is one of
   * missing / corrupt / stale / live; staleness uses the PID plus the idle timeout
   * recorded in the lease itself (never PID liveness alone, since PIDs are reused).
   */
  function readLeaseState() {
    let stat;
    try {
      stat = fs.statSync(leasePath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { status: 'missing' };
      }
      throw storageError(`Driver lease "${leasePath}" cannot be read`, err);
    }

    let raw;
    try {
      raw = fs.readFileSync(leasePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { status: 'missing' };
      }
      throw storageError(`Driver lease "${leasePath}" cannot be read`, err);
    }

    const mtimeMs = stat.mtimeMs;
    const ageMs = Math.max(0, Date.now() - mtimeMs);
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    const base = { dev: stat.dev, ino: stat.ino, mtimeMs, ageMs };
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !Number.isInteger(data.pid) ||
      data.pid <= 0 ||
      typeof data.token !== 'string' ||
      data.token.length === 0
    ) {
      return { ...base, status: 'corrupt', data: null };
    }

    const lastActivityMs = Date.parse(
      typeof data.lastActivityAt === 'string' ? data.lastActivityAt : '',
    );
    if (!Number.isFinite(lastActivityMs)) {
      return { ...base, status: 'corrupt', data: null };
    }

    const leaseIdleMs = normalizeIdleMs(data.idleMs);
    const sinceActivityMs = now() - lastActivityMs;
    const details = {
      ...base,
      data,
      leaseIdleMs,
      secondsSinceActivity: Math.max(0, Math.floor(sinceActivityMs / 1000)),
      secondsUntilExpiry: Math.max(0, Math.ceil((leaseIdleMs - sinceActivityMs) / 1000)),
    };

    if (!isPidAlive(data.pid)) {
      return { ...details, status: 'stale', staleReason: 'dead-pid' };
    }
    if (sinceActivityMs >= leaseIdleMs) {
      return { ...details, status: 'stale', staleReason: 'idle-timeout' };
    }
    return { ...details, status: 'live' };
  }

  function holderSummary(state) {
    if (!state?.data) {
      return {
        account,
        pid: null,
        cwd: null,
        secondsSinceActivity: 0,
        secondsUntilExpiry: 0,
      };
    }
    return {
      account: state.data.account ?? null,
      pid: state.data.pid ?? null,
      cwd: state.data.cwd ?? null,
      port: state.data.port ?? null,
      acquiredAt: state.data.acquiredAt ?? null,
      lastActivityAt: state.data.lastActivityAt ?? null,
      idleMs: state.leaseIdleMs,
      secondsSinceActivity: state.secondsSinceActivity ?? 0,
      secondsUntilExpiry: state.secondsUntilExpiry ?? 0,
    };
  }

  function removeVerified(expected) {
    let stat;
    try {
      stat = fs.lstatSync(leasePath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        return;
      }
      throw storageError(`Driver lease "${leasePath}" cannot be inspected`, err);
    }
    if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
      return;
    }
    try {
      fs.unlinkSync(leasePath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw storageError(`Driver lease "${leasePath}" cannot be removed`, err);
      }
    }
  }

  function writeLease({ acquiredAt } = {}) {
    const timestamp = new Date(now()).toISOString();
    const payload = {
      pid,
      token,
      account,
      profileDir: resolvedProfileDir,
      cwd,
      port,
      acquiredAt,
      lastActivityAt: timestamp,
      idleMs,
    };
    try {
      writeLeaseFileAtomic(leasePath, payload);
    } catch (err) {
      throw storageError(`Driver lease "${leasePath}" cannot be written`, err);
    }
    return payload;
  }

  /**
   * Serialize every lease mutation with a transient guard file. The guard reuses the
   * account-lock primitives (`wx` create, PID/mtime staleness, inode-verified removal).
   */
  async function withLeaseGuard(fn) {
    ensureLeaseDir();
    const startedAt = Date.now();
    for (;;) {
      let ownership = null;
      try {
        ownership = createExclusiveLockFile(guardPath, {
          pid: process.pid,
          token: crypto.randomUUID(),
          target: path.basename(leasePath),
          acquiredAt: new Date().toISOString(),
        });
      } catch (err) {
        if (err.code !== 'EEXIST') {
          throw storageError(`Driver lease guard "${guardPath}" cannot be created`, err);
        }

        let guardState;
        try {
          guardState = inspectLockFile(guardPath);
        } catch (inspectErr) {
          throw storageError(`Driver lease guard "${guardPath}" cannot be inspected`, inspectErr);
        }
        if (guardState.status === 'missing') {
          continue;
        }

        const guardAgeMs = Date.now() - guardState.mtimeMs;
        const guardStale =
          guardState.status === 'stale' ||
          (guardState.status === 'corrupt' && guardAgeMs >= CORRUPT_LEASE_GRACE_MS) ||
          guardAgeMs >= GUARD_STALE_MS;
        if (guardStale) {
          try {
            const currentStat = fs.lstatSync(guardPath);
            if (currentStat.dev === guardState.dev && currentStat.ino === guardState.ino) {
              fs.unlinkSync(guardPath);
            }
          } catch (unlinkErr) {
            if (unlinkErr.code !== 'ENOENT') {
              throw storageError(`Driver lease guard "${guardPath}" cannot be removed`, unlinkErr);
            }
          }
          continue;
        }

        if (Date.now() - startedAt >= GUARD_TIMEOUT_MS) {
          throw new DriverLeaseStorageError(
            `Timed out waiting for the driver lease guard "${guardPath}"`,
            { leasePath },
          );
        }
        await delay(GUARD_POLL_MS);
        continue;
      }

      try {
        return await fn();
      } finally {
        releaseVerifiedLockFile(guardPath, ownership);
      }
    }
  }

  return {
    leasePath,
    idleMs,
    token,
    profileDir: resolvedProfileDir,

    /**
     * Atomically acquire or renew the lease.
     * Returns `{ acquired: true }` or `{ acquired: false, holder }` when another live
     * session owns it. Storage failures throw `DriverLeaseStorageError` (fail closed).
     */
    async acquire() {
      return withLeaseGuard(async () => {
        let current = readLeaseState();

        // A corrupt file may be mid-creation by an older writer; give it the same brief
        // grace the account lock uses, then take it over. It must never block forever.
        if (current.status === 'corrupt' && current.ageMs < CORRUPT_LEASE_GRACE_MS) {
          await delay(CORRUPT_LEASE_GRACE_MS - current.ageMs + 5);
          current = readLeaseState();
        }

        if (current.status === 'live' && current.data?.token !== token) {
          return { acquired: false, holder: holderSummary(current) };
        }
        if (current.status === 'live') {
          // Already ours: renew instead of contending with ourselves.
          acquiredAtIso = current.data.acquiredAt ?? new Date(now()).toISOString();
          writeLease({ acquiredAt: acquiredAtIso });
          return { acquired: true };
        }

        // Missing, stale, or corrupt (aged): safe takeover under the guard lock. A
        // rename is atomic, so concurrent readers always see a complete lease.
        acquiredAtIso = new Date(now()).toISOString();
        writeLease({ acquiredAt: acquiredAtIso });
        return { acquired: true };
      });
    },

    /**
     * Renew only while the on-disk token is still ours. Stale leases, missing files,
     * and takeovers by another session all return `{ refreshed: false }`.
     */
    async refresh() {
      return withLeaseGuard(async () => {
        const current = readLeaseState();
        if (current.status !== 'live' || current.data?.token !== token) {
          return {
            refreshed: false,
            reason: current.status === 'live' ? 'not-owner' : current.status,
            holder: current.status === 'live' ? holderSummary(current) : null,
          };
        }
        acquiredAtIso = current.data.acquiredAt ?? new Date(now()).toISOString();
        writeLease({ acquiredAt: acquiredAtIso });
        return { refreshed: true };
      });
    },

    /**
     * Release only when the on-disk token is still ours; a replaced lease is untouched.
     */
    async release() {
      return withLeaseGuard(async () => {
        const current = readLeaseState();
        if (current.status === 'missing') {
          return { released: false, reason: 'missing' };
        }
        if (current.data?.token !== token) {
          return { released: false, reason: 'not-owner' };
        }
        removeVerified(current);
        acquiredAtIso = null;
        return { released: true };
      });
    },

    /**
     * Read-only snapshot of the lease (also reports `heldByUs`).
     */
    inspect() {
      const state = readLeaseState();
      return {
        ...state,
        leasePath,
        idleMs: state.leaseIdleMs ?? idleMs,
        heldByUs: state.status === 'live' && state.data?.token === token,
        holder: state.status === 'live' || state.status === 'stale' ? holderSummary(state) : null,
      };
    },
  };
}
