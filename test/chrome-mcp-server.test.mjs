import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildChromeArgs,
  buildMcpArgs,
  ownsBrowserProcess,
  parseLsofListenerPids,
  parseSsListenerPids,
  parseUserDataDirFromCommandString,
  parseUserDataDirFromCommandLine,
  parseWindowsListenerPids,
  resolveChromeMcpConfig,
  shouldCloseChromeOnExit,
  verifyCdpProfile,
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

  const relative = resolveChromeMcpConfig({
    HOME: '/Users/example',
    GEMINI_CHROME_PROFILE_DIR: './profiles/work',
  });
  assert.equal(relative.profileDir, path.resolve('./profiles/work'));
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

test('chrome-mcp-server: parseUserDataDirFromCommandLine reads both flag forms', () => {
  assert.equal(
    parseUserDataDirFromCommandLine(['--no-first-run', '--user-data-dir=/tmp/profile']),
    '/tmp/profile',
  );
  assert.equal(parseUserDataDirFromCommandLine(['--user-data-dir', '/tmp/profile']), '/tmp/profile');
  assert.equal(parseUserDataDirFromCommandLine(['--user-data-dir']), null);
  assert.equal(parseUserDataDirFromCommandLine(['--no-first-run']), null);
  assert.equal(parseUserDataDirFromCommandLine([]), null);
});

test('chrome-mcp-server: parseUserDataDirFromCommandString reads quoted and unquoted profiles', () => {
  assert.equal(
    parseUserDataDirFromCommandString(
      '/Applications/Google Chrome --user-data-dir=/tmp/profile --remote-debugging-port=9333',
    ),
    '/tmp/profile',
  );
  assert.equal(
    parseUserDataDirFromCommandString('chrome --user-data-dir "/tmp/with space" --no-first-run'),
    '/tmp/with space',
  );
  assert.equal(parseUserDataDirFromCommandString('chrome --no-first-run'), null);

  // Whole-argument quoting must not leave a stray quote in the reported path.
  assert.equal(
    parseUserDataDirFromCommandString('chrome.exe "--user-data-dir=C:\\g\\work" --no-first-run'),
    'C:\\g\\work',
  );
  // Chrome uses the last occurrence; a flag embedded in another argument is not a flag.
  assert.equal(
    parseUserDataDirFromCommandString('chrome --user-data-dir=/p/work --user-data-dir=/p/personal'),
    '/p/personal',
  );
  assert.equal(
    parseUserDataDirFromCommandString('chrome --disk-cache-dir=/x/--user-data-dir=/p/work'),
    null,
  );
  // `ps` output ends with a newline.
  assert.equal(parseUserDataDirFromCommandString('chrome --user-data-dir=/tmp/profile\n'), '/tmp/profile');
  // An unquoted value containing " -x" must not be reported as a truncated, non-existent path.
  assert.equal(
    parseUserDataDirFromCommandString(
      'chrome --user-data-dir=/tmp/Data -Work/p --remote-debugging-port=9333',
    ),
    '/tmp/Data -Work/p',
  );
});

test('chrome-mcp-server: verifyCdpProfile refuses to attach to another account or an unknown profile', async () => {
  const matching = await verifyCdpProfile(9333, '/tmp/work', {
    getListeningPids: async () => [111],
    readLockPid: async () => 111,
    getCommandLine: async () => 'chrome --user-data-dir=/tmp/work --remote-debugging-port=9333',
  });
  assert.equal(matching.ok, true);
  assert.equal(matching.reason, 'match');
  assert.equal(matching.ownerPid, 111);

  const mismatch = await verifyCdpProfile(9333, '/tmp/work', {
    getListeningPids: async () => [111],
    readLockPid: async () => {
      throw new Error('ENOENT');
    },
    getCommandLine: async () => 'Google Chrome --user-data-dir=/tmp/personal --remote-debugging-port=9333',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'mismatch');
  assert.equal(mismatch.actualProfileDir, '/tmp/personal');

  const unreadable = await verifyCdpProfile(9333, '/tmp/work', {
    getListeningPids: async () => [111],
    readLockPid: async () => null,
    getCommandLine: async () => {
      throw new Error('CDP WebSocket connection failed.');
    },
  });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.reason, 'unverified');
  assert.match(unreadable.error, /WebSocket/);

  const noListener = await verifyCdpProfile(9333, '/tmp/work', {
    getListeningPids: async () => [],
    readLockPid: async () => 111,
  });
  assert.equal(noListener.ok, false);
  assert.equal(noListener.reason, 'unverified');
  assert.match(noListener.error, /No process is listening/);
});

test('chrome-mcp-server: ownership comes from the profile lock, so path prefixes and spaces cannot spoof it', async () => {
  // A Chrome using `/p/work 2` must not satisfy an account configured for `/p/work`.
  const spaceSibling = await verifyCdpProfile(9333, '/p/work', {
    getListeningPids: async () => [700],
    readLockPid: async () => {
      throw new Error('ENOENT');
    },
    getCommandLine: async () => 'chrome --user-data-dir=/p/work 2 --remote-debugging-port=9333',
  });
  assert.equal(spaceSibling.ok, false);

  // A stale lock whose PID is not the listener proves nothing, even if a command line looks similar.
  const staleLock = await verifyCdpProfile(9333, '/p/work', {
    getListeningPids: async () => [700],
    readLockPid: async () => 999,
    getCommandLine: async () => 'chrome --user-data-dir=/p/personal --disk-cache-dir=/p/work',
  });
  assert.equal(staleLock.ok, false);
  assert.equal(staleLock.reason, 'mismatch');
  assert.equal(staleLock.actualProfileDir, '/p/personal');
});

test('chrome-mcp-server: a copied lock naming another profile\'s Chrome is refused', async () => {
  // `cp -R personal cloned` copies the SingletonLock symlink, which still names personal's PID.
  const res = await verifyCdpProfile(9333, '/profiles/cloned', {
    getListeningPids: async () => [55679],
    readLockPid: async () => 55679,
    getCommandLine: async () => 'chrome --user-data-dir=/profiles/personal --remote-debugging-port=9333',
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'mismatch');
  assert.equal(res.actualProfileDir, '/profiles/personal');

  // A non-ASCII profile path is compared literally, so a copied lock is still refused.
  const nonAscii = await verifyCdpProfile(9333, '/profiles/张三', {
    getListeningPids: async () => [700],
    readLockPid: async () => 700,
    getCommandLine: async () => 'chrome --user-data-dir=/tmp/escaped --remote-debugging-port=9333',
  });
  assert.equal(nonAscii.ok, false);

  const nonAsciiMatch = await verifyCdpProfile(9333, '/profiles/张三', {
    getListeningPids: async () => [700],
    readLockPid: async () => 700,
    getCommandLine: async () => 'chrome --user-data-dir=/profiles/张三 --remote-debugging-port=9333',
  });
  assert.equal(nonAsciiMatch.ok, true);
  assert.equal(nonAsciiMatch.ownerPid, 700);
});

test('chrome-mcp-server: a spaced profile path is matched literally and can attach', async () => {
  const res = await verifyCdpProfile(9333, '/x/My Data/personal', {
    getListeningPids: async () => [700],
    readLockPid: async () => 700,
    getCommandLine: async () =>
      'chrome --user-data-dir=/x/My Data/personal --remote-debugging-port=9333',
  });
  assert.equal(res.ok, true);
  assert.equal(res.ownerPid, 700);

  const sibling = await verifyCdpProfile(9333, '/x/My Data/personal', {
    getListeningPids: async () => [700],
    readLockPid: async () => 700,
    getCommandLine: async () =>
      'chrome --user-data-dir=/x/My Data/personal-2 --remote-debugging-port=9333',
  });
  assert.equal(sibling.ok, false);
});

test('chrome-mcp-server: Windows has no SingletonLock and verifies from the quoted command line', async () => {
  const workProfile = 'C:\\Users\\Jane Doe\\.gemini-web-media\\profiles\\work';
  const match = await verifyCdpProfile(9333, workProfile, {
    platform: 'win32',
    getListeningPids: async () => [700],
    readLockPid: async () => {
      throw new Error('Windows Chrome has no SingletonLock');
    },
    getCommandLine: async () =>
      `chrome.exe "--user-data-dir=${workProfile}" --remote-debugging-port=9333`,
  });
  assert.equal(match.ok, true);
  assert.equal(match.ownerPid, 700);

  const mismatch = await verifyCdpProfile(9333, workProfile, {
    platform: 'win32',
    getListeningPids: async () => [700],
    readLockPid: async () => null,
    getCommandLine: async () =>
      'chrome.exe "--user-data-dir=C:\\Users\\Jane Doe\\.gemini-web-media\\profiles\\personal"',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'mismatch');
});

test('chrome-mcp-server: POSIX never grants ownership from the command line alone', async () => {
  // `ps` prints `/p/work 2` unquoted, which tokenizes like `/p/work` plus an extra argument.
  const res = await verifyCdpProfile(9333, '/p/work 2', {
    getListeningPids: async () => [700],
    readLockPid: async () => null,
    getCommandLine: async () => 'chrome --user-data-dir=/p/work 2 --remote-debugging-port=9333',
  });
  assert.equal(res.ok, false);
});

test('chrome-mcp-server: listener parsers ignore IPv6-only sockets that 127.0.0.1 cannot reach', () => {
  // Two Chromes on one port: one owns 127.0.0.1, the other fell back to [::1].
  const lsofDualStack = [
    'p6250',
    'f51',
    'n[::1]:9453',
    'p6251',
    'f57',
    'n127.0.0.1:9453',
    '',
  ].join('\n');
  assert.deepEqual(parseLsofListenerPids(lsofDualStack), [6251]);

  const lsofWildcard = ['p700', 'f3', 'n*:9333'].join('\n');
  assert.deepEqual(parseLsofListenerPids(lsofWildcard), [700]);

  const ssDualStack = [
    'LISTEN 0 511 [::1]:9453 [::]:* users:(("chrome",pid=6250,fd=51))',
    'LISTEN 0 511 127.0.0.1:9453 0.0.0.0:* users:(("chrome",pid=6251,fd=57))',
    '',
  ].join('\n');
  assert.deepEqual(parseSsListenerPids(ssDualStack), [6251]);

  const windowsDualStack = ['::1 6250', '127.0.0.1 6251', ''].join('\r\n');
  assert.deepEqual(parseWindowsListenerPids(windowsDualStack), [6251]);

  assert.deepEqual(parseLsofListenerPids(''), []);
  assert.deepEqual(parseSsListenerPids(''), []);
  assert.deepEqual(parseWindowsListenerPids(''), []);
});

test('chrome-mcp-server: a missing lsof still falls through to ss', async () => {
  const calls = [];
  const execFile = async (command, args) => {
    calls.push(command);
    if (command.includes('lsof')) {
      const err = new Error('spawn lsof ENOENT');
      err.code = 'ENOENT';
      err.stdout = '';
      throw err;
    }
    assert.equal(command, 'ss');
    assert.deepEqual(args, ['-ltnpH', 'sport = :9333']);
    return { stdout: 'LISTEN 0 511 127.0.0.1:9333 0.0.0.0:* users:(("chrome",pid=4242,fd=9))' };
  };

  const res = await verifyCdpProfile(9333, '/tmp/work', {
    execFile,
    readLockPid: async () => 4242,
  });

  assert.deepEqual(calls, ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof', 'ss']);
  assert.equal(res.ok, true);
  assert.deepEqual(res.listenerPids, [4242]);
});

test('chrome-mcp-server: a spawn EACCES on a PATH entry still falls through to the next lsof', async () => {
  const calls = [];
  const execFile = async (command) => {
    calls.push(command);
    if (command === 'lsof') {
      const err = new Error('spawn lsof EACCES');
      err.code = 'EACCES';
      err.stdout = '';
      throw err;
    }
    assert.equal(command, '/usr/sbin/lsof');
    return { stdout: 'p4242\nf9\nn127.0.0.1:9333\n' };
  };

  const res = await verifyCdpProfile(9333, '/tmp/work', {
    execFile,
    readLockPid: async () => 4242,
  });

  assert.deepEqual(calls, ['lsof', '/usr/sbin/lsof']);
  assert.equal(res.ok, true);
});

test('chrome-mcp-server: a second Chrome on [::1] never satisfies the 127.0.0.1 check', async () => {
  const getCommandLine = async (pid) =>
    pid === 6251
      ? 'chrome --user-data-dir=/tmp/personal --remote-debugging-port=9333'
      : 'chrome --user-data-dir=/tmp/work --remote-debugging-address=::1 --remote-debugging-port=9333';

  const res = await verifyCdpProfile(9333, '/tmp/work', {
    execFile: async (command) =>
      command === 'lsof'
        ? { stdout: 'p6250\nf51\nn[::1]:9333\np6251\nf57\nn127.0.0.1:9333\n' }
        : { stdout: '' },
    getCommandLine,
    readLockPid: async () => null,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'mismatch');
  assert.deepEqual(res.listenerPids, [6251]);
});

test('chrome-mcp-server: shouldCloseChromeOnExit only closes a Chrome this wrapper launched on request', () => {
  assert.equal(shouldCloseChromeOnExit({ launchedChrome: true, closeOnExit: true }), true);
  assert.equal(shouldCloseChromeOnExit({ launchedChrome: true, closeOnExit: false }), false);
  assert.equal(shouldCloseChromeOnExit({ launchedChrome: false, closeOnExit: true }), false);
  assert.equal(shouldCloseChromeOnExit({}), false);
});

test('chrome-mcp-server: a spawned child that handed off to an existing Chrome is not treated as launched', () => {
  // Chrome reuses an existing instance for the same profile: our child exits and another PID listens.
  assert.equal(ownsBrowserProcess(5000, { listenerPids: [4000] }), false);
  assert.equal(ownsBrowserProcess(5000, { listenerPids: [5000] }), true);
  assert.equal(ownsBrowserProcess(5000, { listenerPids: [4000, 5000] }), true);
  assert.equal(ownsBrowserProcess(5000, { ownerPid: 5000, listenerPids: [] }), true);
  assert.equal(ownsBrowserProcess(5000, { ownerPid: 4000, listenerPids: [] }), false);
  assert.equal(ownsBrowserProcess(5000, { listenerPids: [] }), false);
  assert.equal(ownsBrowserProcess(null, { listenerPids: [5000] }), false);
  assert.equal(ownsBrowserProcess(undefined, {}), false);
});
