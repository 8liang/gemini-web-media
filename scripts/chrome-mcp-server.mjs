#!/usr/bin/env node
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  findChromeExecutable,
  parseUserDataDirFromArgs,
  parseUserDataDirFromCommandString,
} from './lib/chrome-launcher.mjs';
import { verifyCdpProfile } from './lib/cdp-endpoint.mjs';
import { createDriverLease, resolveDriverLeaseIdleMs } from './lib/driver-lease.mjs';
import { createLeaseProxy } from './lib/mcp-lease-proxy.mjs';
import { resolveStateHome } from './lib/state-store.mjs';

// CDP ownership lives in lib so the CLI can verify endpoints without importing this server module.
export {
  findListeningPids,
  parseDebuggingPortFromCommandLine,
  parseLsofListenerPids,
  parseSsListenerPids,
  parseWindowsListenerPids,
  verifyCdpProfile,
} from './lib/cdp-endpoint.mjs';

const GEMINI_URL = 'https://gemini.google.com/app';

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

const SHUTDOWN_DRAIN_MS = 3000;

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
  const mcpCommand = config.mcpCli || config.mcpCommand;
  const spawnMcp = () =>
    config.mcpCli
      ? spawn(process.execPath, [config.mcpCli, ...mcpArgs], {
          stdio: ['pipe', 'pipe', 'inherit'],
        })
      : spawn(config.mcpCommand, mcpArgs, { stdio: ['pipe', 'pipe', 'inherit'] });

  // The lease is only taken on the first tools/call (see lib/mcp-lease-proxy.mjs), so an
  // idle session never blocks another session from mounting its MCP server.
  const lease = createDriverLease({
    stateHome: resolveStateHome(process.env),
    profileDir: config.profileDir,
    account: config.account,
    port: config.port,
    idleMs: resolveDriverLeaseIdleMs(process.env),
  });

  let proxy;
  try {
    proxy = createLeaseProxy({
      input: process.stdin,
      output: process.stdout,
      spawnChild: spawnMcp,
      lease,
      account: config.account,
    });
  } catch (err) {
    process.stderr.write(
      `Failed to start the Chrome MCP server "${mcpCommand}": ${err?.message || err}\n`,
    );
    process.exit(1);
  }
  const mcp = proxy.child;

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

  let shuttingDown = false;
  const shutdown = async (code) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await lease.release();
    } catch {
      // Best-effort: a stale lease expires on its own.
    }
    // Flush relayed stdout before exiting so the last response is not truncated.
    // Bounded: a client that stopped reading must not keep this wrapper alive.
    await Promise.race([proxy.flush(), delay(SHUTDOWN_DRAIN_MS)]);
    await cleanup();
    process.exit(code);
  };

  // `exit` can fire while the final response is still in the stdout pipe; `close` fires once it
  // has been read. The timer covers a grandchild that inherited the pipe and keeps it open.
  mcp.on('exit', (code) => {
    setTimeout(() => void shutdown(code ?? 0), SHUTDOWN_DRAIN_MS);
  });
  mcp.on('close', (code) => {
    void shutdown(code ?? 0);
  });
  mcp.on('error', (err) => {
    process.stderr.write(
      `Failed to start the Chrome MCP server "${mcpCommand}": ${err?.message || err}. ` +
        'Install @playwright/mcp (npm install -g @playwright/mcp) or set ' +
        'GEMINI_PLAYWRIGHT_MCP_CLI to its cli.js path.\n',
    );
    void shutdown(1);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      try {
        mcp.kill(signal);
      } catch {}
      void shutdown(0);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
