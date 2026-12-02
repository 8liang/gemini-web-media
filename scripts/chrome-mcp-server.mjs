#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  commandLineReferencesProfile,
  findChromeExecutable,
  parseSingletonLockPid,
  parseUserDataDirFromArgs,
  parseUserDataDirFromCommandString,
  readProcessCommandLine,
} from './lib/chrome-launcher.mjs';

const GEMINI_URL = 'https://gemini.google.com/app';
const execFileAsync = promisify(execFile);

/**
 * Resolve Chrome MCP launch settings from environment variables.
 * Chrome is launched as a normal browser and Playwright MCP attaches over CDP,
 * which keeps the profile's keychain-encrypted cookies intact.
 */
export function resolveChromeMcpConfig(env = process.env) {
  const account = String(env?.GEMINI_WEB_MEDIA_ACCOUNT || 'personal').trim() || 'personal';
  const homeDir = String(
    env?.GEMINI_WEB_MEDIA_HOME || path.join(env?.HOME || os.homedir(), '.gemini-web-media'),
  );
  const profileDir =
    path.resolve(
      String(env?.GEMINI_CHROME_PROFILE_DIR || '').trim() || path.join(homeDir, 'profiles', account),
    );
  const rawPort = Number(env?.GEMINI_CHROME_CDP_PORT || 9333);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 9333;
  const mcpCommand = String(env?.GEMINI_PLAYWRIGHT_MCP || 'playwright-mcp').trim() || 'playwright-mcp';
  const mcpCli = String(env?.GEMINI_PLAYWRIGHT_MCP_CLI || '').trim();
  const rawActionTimeout = Number(env?.GEMINI_MCP_ACTION_TIMEOUT_MS || 15000);
  const actionTimeoutMs =
    Number.isInteger(rawActionTimeout) && rawActionTimeout >= 1000 ? rawActionTimeout : 15000;
  const closeOnExit = String(env?.GEMINI_CHROME_CLOSE_ON_EXIT || '').trim() === '1';
  return { account, profileDir, port, mcpCommand, mcpCli, actionTimeoutMs, closeOnExit };
}

export function buildChromeArgs(config, url = GEMINI_URL) {
  return [
    `--user-data-dir=${config.profileDir}`,
    `--remote-debugging-port=${config.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    url,
  ];
}

export function buildMcpArgs(config) {
  return [
    '--cdp-endpoint',
    `http://127.0.0.1:${config.port}`,
    '--timeout-action',
    String(config.actionTimeoutMs ?? 15000),
  ];
}

async function isCdpReady(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

export { parseUserDataDirFromArgs as parseUserDataDirFromCommandLine, parseUserDataDirFromCommandString };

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

async function findListeningPids(port, deps = {}) {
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

function sameProfilePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') {
    return false;
  }
  const resolve = (value) => {
    const resolved = path.resolve(value.trim()).replace(/[\\/]+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin'
      ? resolved.toLowerCase()
      : resolved;
  };
  return resolve(left) === resolve(right);
}

function formatCdpProfileError(config, verification) {
  const differentProfile =
    verification.reason === 'mismatch' &&
    verification.actualProfileDir &&
    !sameProfilePath(verification.actualProfileDir, config.profileDir);
  if (differentProfile) {
    return (
      `CDP port ${config.port} is served by another Chrome process with profile "${verification.actualProfileDir}", ` +
      `but account "${config.account}" uses "${config.profileDir}". Refusing to attach to another account's Chrome. ` +
      'Close that Chrome window or choose a different GEMINI_CHROME_CDP_PORT for this account.\n'
    );
  }
  return (
    `Could not prove that Chrome on CDP port ${config.port} uses profile "${config.profileDir}"` +
    `${verification.error ? ` (${verification.error})` : ''}. ` +
    'Refusing to attach because it may belong to another account. Close the existing Chrome on that port ' +
    'or choose a different GEMINI_CHROME_CDP_PORT.\n'
  );
}

/**
 * Keep-alive is the default, so only close Chrome that this wrapper launched and the user opted into closing.
 */
export function shouldCloseChromeOnExit({ launchedChrome = false, closeOnExit = false } = {}) {
  return Boolean(launchedChrome && closeOnExit);
}

/**
 * A spawned Chrome only counts as ours when its PID is the process listening on the CDP port.
 * Otherwise Chrome handed the profile to an existing instance and our child already exited.
 */
export function ownsBrowserProcess(childPid, verification) {
  if (!Number.isInteger(childPid)) {
    return false;
  }
  if (verification?.ownerPid === childPid) {
    return true;
  }
  const pids = Array.isArray(verification?.listenerPids) ? verification.listenerPids : [];
  return pids.includes(childPid);
}

async function closeBrowser(port) {
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    if (!version?.webSocketDebuggerUrl) return;
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve) => {
      ws.onopen = resolve;
      ws.onerror = resolve;
    });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await delay(800);
  } catch {
    // Best-effort cleanup only.
  }
}

async function main() {
  const config = resolveChromeMcpConfig();
  let chrome = null;
  // Spawning a child is not enough: Chrome hands off to an already-running instance for the same
  // profile and exits, so only a child that actually owns the port counts as "launched by us".
  let ownsBrowser = false;
  const cdpReady = await isCdpReady(config.port);

  if (cdpReady) {
    const verification = await verifyCdpProfile(config.port, config.profileDir);
    if (!verification.ok) {
      process.stderr.write(formatCdpProfileError(config, verification));
      process.exit(1);
    }
  } else {
    const chromePath = findChromeExecutable();
    if (!chromePath) {
      process.stderr.write('Google Chrome executable not found; set GEMINI_CHROME_PATH.\n');
      process.exit(1);
    }
    chrome = spawn(chromePath, buildChromeArgs(config), { detached: true, stdio: 'ignore' });
    chrome.unref();

    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      await delay(500);
      if (await isCdpReady(config.port)) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      process.stderr.write(`Chrome did not expose CDP on port ${config.port}.\n`);
      try {
        chrome.kill();
      } catch {}
      process.exit(1);
    }

    // A concurrent wrapper can win `127.0.0.1:<port>` first; the Chrome we just launched may have
    // silently landed on `[::1]`. Re-verify so we never attach to the winner's account.
    const verification = await verifyCdpProfile(config.port, config.profileDir);
    if (!verification.ok) {
      process.stderr.write(formatCdpProfileError(config, verification));
      try {
        chrome.kill();
      } catch {}
      process.exit(1);
    }
    ownsBrowser = ownsBrowserProcess(chrome.pid, verification);
  }

  const mcpArgs = buildMcpArgs(config);
  const mcp = config.mcpCli
    ? spawn(process.execPath, [config.mcpCli, ...mcpArgs], { stdio: 'inherit' })
    : spawn(config.mcpCommand, mcpArgs, { stdio: 'inherit' });

  const cleanup = async () => {
    // Keep the browser alive by default: MCP clients reconnect and restart servers between turns,
    // and closing Chrome here can abort a generation that is still running in another turn.
    if (!shouldCloseChromeOnExit({ launchedChrome: ownsBrowser, closeOnExit: config.closeOnExit })) {
      return;
    }
    // Closing works by port, so re-verify that our own child still owns it.
    const verification = await verifyCdpProfile(config.port, config.profileDir);
    if (verification.ok && ownsBrowserProcess(chrome?.pid, verification)) {
      await closeBrowser(config.port);
    }
  };

  mcp.on('exit', async (code) => {
    await cleanup();
    process.exit(code ?? 0);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      try {
        mcp.kill(signal);
      } catch {}
      await cleanup();
      process.exit(0);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
