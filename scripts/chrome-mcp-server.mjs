#!/usr/bin/env node
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { findChromeExecutable } from './lib/chrome-launcher.mjs';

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
    String(env?.GEMINI_CHROME_PROFILE_DIR || '').trim() || path.join(homeDir, 'profiles', account);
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

  if (!(await isCdpReady(config.port))) {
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
  }

  const mcpArgs = buildMcpArgs(config);
  const mcp = config.mcpCli
    ? spawn(process.execPath, [config.mcpCli, ...mcpArgs], { stdio: 'inherit' })
    : spawn(config.mcpCommand, mcpArgs, { stdio: 'inherit' });

  const cleanup = async () => {
    // Keep the browser alive by default: MCP clients reconnect and restart servers between turns,
    // and closing Chrome here can abort a generation that is still running in another turn.
    if (chrome && config.closeOnExit) await closeBrowser(config.port);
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
