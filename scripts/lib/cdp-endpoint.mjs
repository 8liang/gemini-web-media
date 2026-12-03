import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  commandLineReferencesProfile,
  parseSingletonLockPid,
  parseUserDataDirFromCommandString,
  readProcessCommandLine,
} from './chrome-launcher.mjs';

const execFileAsync = promisify(execFile);
const DEBUGGING_PORT_FLAG = '--remote-debugging-port';

/**
 * The wrapper always connects to 127.0.0.1, so IPv6-only listeners must never satisfy the check.
 * A dual-stack Chrome can bind `[::1]:<port>` when another Chrome already owns `127.0.0.1:<port>`.
 */
function isIpv4ListenerAddress(address) {
  const value = String(address ?? '').trim();
  if (value.length === 0) return false;
  return !value.startsWith('[') && value !== '::' && value !== '::1';
}

export function parseLsofListenerPids(stdout) {
  const pids = [];
  let currentPid = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const pid = Number(line.slice(1));
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : null;
      continue;
    }
    if (line.startsWith('n') && currentPid !== null) {
      const name = line.slice(1);
      const address = name.includes('->') ? name.split('->')[0] : name;
      if (isIpv4ListenerAddress(address)) {
        pids.push(currentPid);
      }
    }
  }
  return [...new Set(pids)];
}

export function parseSsListenerPids(stdout) {
  const pids = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4) continue;
    // Columns: State Recv-Q Send-Q Local:Port Peer:Port Process
    if (!isIpv4ListenerAddress(columns[3])) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      pids.push(Number(match[1]));
    }
  }
  return [...new Set(pids)];
}

export function parseWindowsListenerPids(stdout) {
  const pids = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+)\s+(\d+)$/);
    if (!match) continue;
    if (!isIpv4ListenerAddress(match[1])) continue;
    pids.push(Number(match[2]));
  }
  return [...new Set(pids)];
}

export async function findListeningPids(port, deps = {}) {
  const run = deps.execFile ?? execFileAsync;
  if (process.platform === 'win32') {
    const { stdout } = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ` +
          'ForEach-Object { "$($_.LocalAddress) $($_.OwningProcess)" }',
      ],
      { windowsHide: true },
    );
    return parseWindowsListenerPids(stdout);
  }

  // MCP hosts often start servers with a minimal PATH, and macOS keeps lsof in /usr/sbin.
  const lsofCandidates = deps.lsofCandidates ?? ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'];
  for (const candidate of lsofCandidates) {
    try {
      const { stdout } = await run(candidate, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn']);
      return parseLsofListenerPids(stdout);
    } catch (err) {
      // Spawn failures (ENOENT, EACCES, ENOTDIR) carry a string code; a real lsof exit is numeric.
      if (typeof err?.code === 'string') {
        continue;
      }
      // lsof exits 1 with empty stdout when nothing is listening on the port.
      if (err?.stdout !== undefined) {
        return parseLsofListenerPids(err.stdout);
      }
      throw err;
    }
  }

  try {
    const { stdout } = await run('ss', ['-ltnpH', `sport = :${port}`]);
    return parseSsListenerPids(stdout);
  } catch (err) {
    if (typeof err?.code === 'string') {
      throw new Error(
        'No listener inspection tool found: neither lsof nor ss is available on PATH or in /usr/sbin.',
      );
    }
    if (err?.stdout !== undefined) {
      return parseSsListenerPids(err.stdout);
    }
    throw err;
  }
}

/**
 * Read the effective `--remote-debugging-port` value from a raw Chrome command line.
 *
 * Chrome honors the last occurrence, so an earlier flag never counts once a later one exists.
 * Only the `=` form is accepted, and ports 0, out-of-range values, and non-numeric values mean
 * Chrome did not expose a usable CDP endpoint. A flag embedded in another argument is ignored.
 */
export function parseDebuggingPortFromCommandLine(commandLine) {
  const text = String(commandLine ?? '');
  let last = null;
  let from = 0;
  while (true) {
    const at = text.indexOf(DEBUGGING_PORT_FLAG, from);
    if (at === -1) {
      return last;
    }
    from = at + DEBUGGING_PORT_FLAG.length;
    const prev = at === 0 ? '' : text[at - 1];
    // Reject flags embedded in another argument (`--disk-cache-dir=/x/--remote-debugging-port=9222`).
    if (at !== 0 && !/[\s"']/.test(prev)) {
      continue;
    }
    if (text[from] !== '=') {
      last = null;
      continue;
    }
    const match = text.slice(from + 1).match(/^(\d+)(?=$|[\s"'])/);
    if (!match) {
      last = null;
      continue;
    }
    const port = Number(match[1]);
    last = Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  }
}

/**
 * Confirm which Chrome profile owns an existing CDP endpoint before attaching.
 *
 * Chrome refuses to report its command line without `--enable-automation`, and `ps` output cannot
 * distinguish `--user-data-dir=/p/work 2` from `--user-data-dir=/p/work` followed by a `2` argument.
 * The profile's own `SingletonLock` records the PID that owns it, which is exact, locale-independent,
 * and space-safe. Refusing to attach is safer than silently using another account's quota and cookies.
 */
export async function verifyCdpProfile(port, profileDir, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const getListeningPids = deps.getListeningPids ?? ((value) => findListeningPids(value, deps));
  const getCommandLine = deps.getCommandLine ?? readProcessCommandLine;
  const readLockPid =
    deps.readLockPid ??
    (async (dir) => parseSingletonLockPid(await fs.promises.readlink(path.join(dir, 'SingletonLock'))));

  let listenerPids;
  try {
    listenerPids = await getListeningPids(port);
  } catch (err) {
    return {
      ok: false,
      reason: 'unverified',
      actualProfileDir: null,
      ownerPid: null,
      listenerPids: [],
      error: err?.message ?? String(err),
    };
  }

  const pids = [...new Set((Array.isArray(listenerPids) ? listenerPids : []).filter(
    (pid) => Number.isInteger(pid) && pid > 0,
  ))];
  if (pids.length === 0) {
    return {
      ok: false,
      reason: 'unverified',
      actualProfileDir: null,
      ownerPid: null,
      listenerPids: [],
      error: `No process is listening on CDP port ${port}.`,
    };
  }

  // Chrome does not create `SingletonLock` on Windows, but Windows quotes arguments that contain
  // spaces, so an exact `--user-data-dir` comparison is unambiguous there.
  if (platform === 'win32') {
    return verifyByCommandLine(pids, profileDir, platform, getCommandLine, { allowMatch: true });
  }

  let lockPid = null;
  try {
    lockPid = await readLockPid(profileDir);
  } catch {
    lockPid = null;
  }
  if (lockPid && pids.includes(lockPid)) {
    // A copied or stale lock still names the wrong PID, so confirm against the command line when it
    // is readable. The comparison is literal, so spaces and non-ASCII paths are handled correctly.
    let commandLine = null;
    try {
      commandLine = await getCommandLine(lockPid);
    } catch {
      commandLine = null;
    }
    if (commandLine && !commandLineReferencesProfile(commandLine, profileDir, platform)) {
      return {
        ok: false,
        reason: 'mismatch',
        actualProfileDir: parseUserDataDirFromCommandString(commandLine),
        ownerPid: null,
        listenerPids: pids,
        error: null,
      };
    }
    return {
      ok: true,
      reason: 'match',
      actualProfileDir: profileDir,
      ownerPid: lockPid,
      listenerPids: pids,
      error: null,
    };
  }

  // On POSIX only the lock can prove ownership: `ps` cannot distinguish `/p/work 2` from `/p/work`.
  return verifyByCommandLine(pids, profileDir, platform, getCommandLine, { allowMatch: false });
}

/**
 * Fall back to the listener's `--user-data-dir`. Used on Windows (no lock file) and to describe
 * why a POSIX verification failed.
 */
async function verifyByCommandLine(pids, profileDir, platform, getCommandLine, opts = {}) {
  const allowMatch = opts.allowMatch === true;
  let actualProfileDir = null;
  let readError = null;
  for (const pid of pids) {
    let commandLine;
    try {
      commandLine = await getCommandLine(pid);
    } catch (err) {
      readError = err;
      continue;
    }
    if (allowMatch && commandLineReferencesProfile(commandLine, profileDir, platform)) {
      return {
        ok: true,
        reason: 'match',
        actualProfileDir: profileDir,
        ownerPid: pid,
        listenerPids: pids,
        error: null,
      };
    }
    actualProfileDir = actualProfileDir ?? parseUserDataDirFromCommandString(commandLine);
  }

  return {
    ok: false,
    reason: actualProfileDir ? 'mismatch' : 'unverified',
    actualProfileDir,
    ownerPid: null,
    listenerPids: pids,
    error: actualProfileDir ? null : readError?.message ?? 'Listener profile could not be determined.',
  };
}
