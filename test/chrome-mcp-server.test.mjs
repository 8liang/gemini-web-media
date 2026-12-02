import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildChromeArgs,
  buildMcpArgs,
  resolveChromeMcpConfig,
} from '../scripts/chrome-mcp-server.mjs';

test('chrome-mcp-server: resolveChromeMcpConfig derives the account profile and validates the port', () => {
  const config = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_WEB_MEDIA_ACCOUNT: 'work',
    GEMINI_CHROME_CDP_PORT: '9444',
    GEMINI_PLAYWRIGHT_MCP: '/opt/bin/playwright-mcp',
  });
  assert.equal(config.account, 'work');
  assert.equal(config.profileDir, path.join('/Users/example', '.gemini-web-media', 'profiles', 'work'));
  assert.equal(config.port, 9444);
  assert.equal(config.mcpCommand, '/opt/bin/playwright-mcp');
  assert.equal(config.mcpCli, '');
  assert.equal(config.actionTimeoutMs, 15000);
  assert.equal(config.closeOnExit, false);

  const cliConfig = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_PLAYWRIGHT_MCP_CLI: '/opt/lib/@playwright/mcp/cli.js',
  });
  assert.equal(cliConfig.mcpCli, '/opt/lib/@playwright/mcp/cli.js');

  const timeoutConfig = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_MCP_ACTION_TIMEOUT_MS: '20000',
    GEMINI_CHROME_CLOSE_ON_EXIT: '1',
  });
  assert.equal(timeoutConfig.actionTimeoutMs, 20000);
  assert.equal(timeoutConfig.closeOnExit, true);

  const fallback = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_CHROME_CDP_PORT: 'not-a-port',
  });
  assert.equal(fallback.account, 'personal');
  assert.equal(fallback.port, 9333);

  const explicit = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_CHROME_PROFILE_DIR: '/custom/profile',
  });
  assert.equal(explicit.profileDir, '/custom/profile');
});

test('chrome-mcp-server: buildChromeArgs launches stock Chrome with CDP and no automation flags', () => {
  const args = buildChromeArgs({ profileDir: '/tmp/profile', port: 9333 });
  assert.deepEqual(args, [
    '--user-data-dir=/tmp/profile',
    '--remote-debugging-port=9333',
    '--no-first-run',
    '--no-default-browser-check',
    'https://gemini.google.com/app',
  ]);
  assert.equal(args.some((arg) => /enable-automation|use-mock-keychain/.test(arg)), false);
});

test('chrome-mcp-server: buildMcpArgs attaches over CDP with a longer action timeout', () => {
  assert.deepEqual(buildMcpArgs({ port: 9333, actionTimeoutMs: 15000 }), [
    '--cdp-endpoint',
    'http://127.0.0.1:9333',
    '--timeout-action',
    '15000',
  ]);
});
