import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GEMINI_URL } from '../scripts/lib/constants.mjs';
import {
  acquireAccountLock,
  getProfileDir,
  upsertAccount,
  withAccountLock,
} from '../scripts/lib/state-store.mjs';
import { parseChatUrl, runRecover } from '../scripts/lib/commands.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'gemini-web-media.mjs');
const CHAT_ID = 'abc123XYZ_-';
const CHAT_URL = `https://gemini.google.com/app/${CHAT_ID}`;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakePage(initialUrl = 'about:blank') {
  let currentUrl = initialUrl;
  return {
    url: () => currentUrl,
    goto: async (url) => {
      currentUrl = url;
    },
    setUrl: (url) => {
      currentUrl = url;
    },
  };
}

function createFakeBrowserDeps(events = [], overrides = {}) {
  const page = overrides.page ?? createFakePage();
  const context = {
    pages: () => [page],
    newPage: async () => page,
    close: async () => {
      events.push('context.close');
    },
  };

  const deps = {
    findChromeExecutable: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    isPlaywrightAvailable: async () => true,
    launchPlaywrightContext: async () => {
      events.push('launchPlaywrightContext');
      return context;
    },
    inspectAuthState: async (currentPage) => ({
      state: 'ready',
      emailHint: 'user@example.com',
      url: currentPage.url(),
    }),
    waitForGenerationResult: async (_page, opts) => {
      events.push(`waitForGenerationResult:${opts.target}`);
      return {
        status: 'ready',
        replyText: 'Here is the media that was already generated.',
        chatUrl: CHAT_URL,
      };
    },
    downloadGeneratedMedia: async (currentPage, opts) => {
      events.push(
        `downloadGeneratedMedia:${typeof opts.startDownload === 'function' ? 'strategy' : 'default'}`,
      );
      const outDir = opts.outputDir ?? makeTempDir('gwm-recover-out-');
      fs.mkdirSync(outDir, { recursive: true });
      let filename = 'recovered.png';
      let filePath = path.join(outDir, filename);
      if (typeof opts.startDownload === 'function') {
        const download = await opts.startDownload(currentPage, { tag: 'button' }, {
          target: opts.target,
          timeoutMs: 5000,
          clickControl: async () => {},
        });
        if (download.suggestedFilename) {
          filename = download.suggestedFilename;
        }
        filePath = path.join(outDir, filename);
        await download.saveAs(filePath);
      } else {
        fs.writeFileSync(filePath, 'png-bytes');
      }
      const stat = fs.statSync(filePath);
      return [
        {
          path: filePath,
          filename,
          mimeType: 'image/png',
          sizeBytes: stat.size,
        },
      ];
    },
    captureDiagnostics: async (_page, diagnosticsDir, tag) => {
      events.push(`captureDiagnostics:${tag}`);
      return {
        snapshotPath: path.join(diagnosticsDir, `${tag}.aria.txt`),
        screenshotPath: path.join(diagnosticsDir, `${tag}.png`),
      };
    },
    isProfileInUse: async () => ({ inUse: false, pid: null }),
    selectCreationTool: async () => {
      events.push('selectCreationTool');
      throw new Error('selectCreationTool must never be called by recover');
    },
    submitVerbatimPrompt: async () => {
      events.push('submitVerbatimPrompt');
      throw new Error('submitVerbatimPrompt must never be called by recover');
    },
    ensureNewChat: async () => {
      events.push('ensureNewChat');
      throw new Error('ensureNewChat must never be called by recover');
    },
    withAccountLock: async (homeDir, account, meta, fn) => {
      events.push(`lock:${meta.command}`);
      return withAccountLock(homeDir, account, meta, fn);
    },
    log: () => {},
    ...overrides,
  };

  const origGoto = page.goto.bind(page);
  page.goto = async (url, gotoOpts) => {
    events.push(`goto:${url}`);
    return origGoto(url, gotoOpts);
  };

  return { page, context, deps };
}

function createAttachFixture(events) {
  const existingPage = {
    closeCalls: 0,
    gotoCalls: [],
    url: () => 'https://gemini.google.com/app/existing-chat',
    goto: async (url) => {
      existingPage.gotoCalls.push(url);
      events.push(`existingPage.goto:${url}`);
    },
    close: async () => {
      existingPage.closeCalls += 1;
      events.push('existingPage.close');
    },
  };
  const ownPage = {
    currentUrl: 'about:blank',
    closeCalls: 0,
    gotoCalls: [],
    url() {
      return this.currentUrl;
    },
    async goto(url) {
      this.gotoCalls.push(url);
      this.currentUrl = url;
      events.push(`ownPage.goto:${url}`);
    },
    async close() {
      ownPage.closeCalls += 1;
      events.push('ownPage.close');
    },
  };
  const context = {
    pages: () => [existingPage],
    newPage: async () => {
      events.push('context.newPage');
      return ownPage;
    },
    newCDPSession: async () => {
      throw new Error('real CDP page session must not be used in this unit test');
    },
  };
  const browser = {
    contexts: () => [context],
    newBrowserCDPSession: async () => {
      throw new Error('real browser CDP session must not be used in this unit test');
    },
    closeCalls: 0,
    async close() {
      browser.closeCalls += 1;
      events.push('browser.close');
    },
  };
  return { browser, context, ownPage, existingPage };
}

function createAttachDeps(events, fixture, overrides = {}) {
  return createFakeBrowserDeps(events, {
    isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
    readProcessCommandLine: async (pid) => {
      events.push(`readProcessCommandLine:${pid}`);
      return 'chrome --user-data-dir=/profile --remote-debugging-port=9555';
    },
    verifyCdpProfile: async (port, profileDir) => {
      events.push(`verifyCdpProfile:${port}:${profileDir}`);
      return { ok: true, reason: 'match', ownerPid: 4242, listenerPids: [4242] };
    },
    connectOverCDP: async (port) => {
      events.push(`connectOverCDP:${port}`);
      return fixture.browser;
    },
    createCdpDownloadSession: async () => ({
      startDownload: async (_page, _button, ctx) => {
        events.push('session.startDownload');
        assert.equal(typeof ctx.clickControl, 'function');
        return {
          suggestedFilename: 'cdp-media.png',
          saveAs: async (dest) => {
            fs.writeFileSync(dest, 'cdp-bytes');
          },
        };
      },
      close: async () => {
        events.push('session.close');
      },
    }),
    ...overrides,
  });
}

test('recover: parseChatUrl accepts Gemini chat URLs and rejects bare, insecure, and look-alike URLs', () => {
  assert.deepEqual(parseChatUrl(CHAT_URL), { chatUrl: CHAT_URL, chatId: CHAT_ID });
  assert.equal(parseChatUrl(`https://gemini.google.com/u/1/app/${CHAT_ID}`).chatId, CHAT_ID);
  assert.equal(parseChatUrl(`https://gemini.google.com/u/0/app/${CHAT_ID}/`).chatId, CHAT_ID);
  assert.equal(parseChatUrl(`https://gemini.google.com/app/${CHAT_ID}?hl=zh-CN`).chatId, CHAT_ID);

  for (const invalid of [
    '',
    '   ',
    'https://gemini.google.com/app',
    'https://gemini.google.com/app/',
    'https://gemini.google.com/u/1/app',
    'https://gemini.google.com/u/1/app/',
    'https://gemini.google.com/app/abc/extra',
    'http://gemini.google.com/app/abc123',
    'ftp://gemini.google.com/app/abc123',
    'https://gemini.google.com.evil.example/app/abc123',
    'https://evilgemini.google.com/app/abc123',
    'https://accounts.google.com/app/abc123',
    'https://gemini.google.com:8443/app/abc123',
    'not a url',
  ]) {
    assert.throws(() => parseChatUrl(invalid), /chat URL/i, `expected rejection for ${JSON.stringify(invalid)}`);
  }
});

test('recover: invalid target, chat URL, and output options fail before launching or connecting', async () => {
  const home = makeTempDir('gwm-recover-invalid-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const cases = [
      { target: 'nope', chatUrl: CHAT_URL },
      { target: 'image', chatUrl: 'https://gemini.google.com/app' },
      { target: 'image', chatUrl: 'http://gemini.google.com/app/abc123' },
      { target: 'image', chatUrl: 'https://gemini.google.com.evil.example/app/abc123' },
      { target: 'image' },
      { target: 'image', chatUrl: CHAT_URL, output: 'a.png', outputDir: '/tmp/out' },
    ];

    for (const opts of cases) {
      const events = [];
      const { deps } = createFakeBrowserDeps(events);
      const res = await runRecover({ ...opts, homeDir: home }, deps);
      assert.equal(res.status, 'error', `expected error for ${JSON.stringify(opts)}`);
      assert.equal(typeof res.error, 'string');
      assert.equal(res.files.length, 0);
      assert.deepEqual(events, [], `no browser work is allowed before validation for ${JSON.stringify(opts)}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: free profile uses the Playwright launcher, returns the 10-field contract, and never submits a prompt', async () => {
  const home = makeTempDir('gwm-recover-free-');
  const outDir = makeTempDir('gwm-recover-free-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const { deps } = createFakeBrowserDeps(events);
    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, outputDir: outDir, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'ok');
    assert.equal(res.backend, 'playwright');
    assert.equal(res.account, 'default');
    assert.equal(res.target, 'image');
    assert.equal(res.prompt, '');
    assert.equal(res.chatUrl, CHAT_URL);
    assert.equal(res.error, null);
    assert.equal(res.actionRequired, null);
    assert.equal(res.replyText, 'Here is the media that was already generated.');
    assert.equal(res.files.length, 1);
    assert.ok(res.files[0].sizeBytes > 0);
    assert.deepEqual(Object.keys(res).sort(), [
      'account',
      'actionRequired',
      'backend',
      'chatUrl',
      'error',
      'files',
      'prompt',
      'replyText',
      'status',
      'target',
    ]);

    assert.ok(events.includes('lock:recover:image'));
    assert.ok(events.includes('launchPlaywrightContext'));
    assert.ok(events.includes(`goto:${CHAT_URL}`));
    assert.ok(events.includes('waitForGenerationResult:image'));
    assert.ok(events.includes('downloadGeneratedMedia:default'));
    assert.equal(events.includes('selectCreationTool'), false);
    assert.equal(events.includes('submitVerbatimPrompt'), false);
    assert.equal(events.includes('ensureNewChat'), false);
    assert.equal(fs.existsSync(path.join(home, 'locks', 'default.lock')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('recover: --verify reports content verification and keeps files when it fails', async () => {
  const home = makeTempDir('gwm-recover-verify-');
  const outDir = makeTempDir('gwm-recover-verify-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(32, 16);
    png.writeUInt32BE(24, 20);

    const downloadWriting = (filename) => async (_page, opts) => {
      const dir = opts.outputDir ?? makeTempDir('gwm-recover-verify-dl-');
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, png);
      return [{ path: filePath, filename, mimeType: 'image/png', sizeBytes: png.length }];
    };

    const okDeps = createFakeBrowserDeps([], {
      downloadGeneratedMedia: downloadWriting('recovered-verified.png'),
    }).deps;
    const okRes = await runRecover(
      {
        target: 'image',
        chatUrl: CHAT_URL,
        outputDir: outDir,
        homeDir: home,
        verify: true,
        chatUrlGraceMs: 50,
        pollMs: 10,
      },
      okDeps,
    );
    assert.equal(okRes.status, 'ok');
    assert.deepEqual(okRes.files[0].verification, {
      ok: true,
      format: 'png',
      width: 32,
      height: 24,
      error: null,
    });
    assert.equal(Object.hasOwn(okRes, 'attempts'), false);

    const badOut = makeTempDir('gwm-recover-verify-bad-');
    try {
      const badDeps = createFakeBrowserDeps([], {
        downloadGeneratedMedia: downloadWriting('recovered-mismatch.png'),
      }).deps;
      const badRes = await runRecover(
        {
          target: 'video',
          chatUrl: CHAT_URL,
          outputDir: badOut,
          homeDir: home,
          verify: true,
          chatUrlGraceMs: 50,
          pollMs: 10,
        },
        badDeps,
      );
      assert.equal(badRes.status, 'error');
      assert.equal(badRes.files.length, 1);
      assert.equal(badRes.files[0].verification.ok, false);
      assert.equal(badRes.files[0].verification.format, 'png');
      assert.match(badRes.error, /verification/i);
      assert.ok(badRes.actionRequired);
      assert.equal(Object.hasOwn(badRes, 'attempts'), false);
      assert.equal(fs.existsSync(badRes.files[0].path), true);
    } finally {
      fs.rmSync(badOut, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('recover: a busy profile attaches over the verified CDP port, opens its own tab, and disconnects', async () => {
  const home = makeTempDir('gwm-recover-attach-');
  const outDir = makeTempDir('gwm-recover-attach-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const fixture = createAttachFixture(events);
    const { deps } = createAttachDeps(events, fixture);

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, outputDir: outDir, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'ok');
    assert.equal(res.backend, 'chrome-mcp');
    assert.equal(res.chatUrl, CHAT_URL);
    assert.equal(res.prompt, '');
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0].filename, 'cdp-media.png');
    assert.equal(fs.readFileSync(res.files[0].path, 'utf8'), 'cdp-bytes');

    const call = (name) => events.findIndex((event) => event.startsWith(`${name}:`));
    assert.ok(call('readProcessCommandLine') !== -1);
    assert.ok(call('readProcessCommandLine') < call('verifyCdpProfile'));
    assert.ok(call('verifyCdpProfile') < call('connectOverCDP'));
    assert.equal(events.includes('connectOverCDP:9555'), true);

    // A new tab is used for the chat; the pre-existing tab is never navigated or closed.
    assert.deepEqual(fixture.ownPage.gotoCalls, [CHAT_URL]);
    assert.deepEqual(fixture.existingPage.gotoCalls, []);
    assert.equal(fixture.existingPage.closeCalls, 0);
    assert.equal(fixture.ownPage.closeCalls, 1);
    assert.equal(fixture.browser.closeCalls, 1);
    assert.equal(events.includes('session.startDownload'), true);
    assert.equal(events.includes('session.close'), true);
    assert.equal(events.includes('selectCreationTool'), false);
    assert.equal(events.includes('submitVerbatimPrompt'), false);
    assert.equal(events.includes('ensureNewChat'), false);
    assert.equal(fs.existsSync(path.join(home, 'locks', 'default.lock')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('recover: attached mode closes only its own tab and disconnects when the wait throws', async () => {
  const home = makeTempDir('gwm-recover-attach-waitfail-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const fixture = createAttachFixture(events);
    const { deps } = createAttachDeps(events, fixture, {
      waitForGenerationResult: async () => {
        throw new Error('wait exploded');
      },
    });

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.match(res.error, /wait exploded/);
    assert.equal(fixture.ownPage.closeCalls, 1);
    assert.equal(fixture.existingPage.closeCalls, 0);
    assert.equal(fixture.browser.closeCalls, 1);
    assert.equal(events.includes('session.close'), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: attached mode disconnects and cleans up when the download throws', async () => {
  const home = makeTempDir('gwm-recover-attach-dlfail-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const fixture = createAttachFixture(events);
    const { deps } = createAttachDeps(events, fixture, {
      downloadGeneratedMedia: async () => {
        throw new Error('download exploded');
      },
    });

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.match(res.error, /download exploded/);
    assert.equal(fixture.ownPage.closeCalls, 1);
    assert.equal(fixture.existingPage.closeCalls, 0);
    assert.equal(fixture.browser.closeCalls, 1);
    assert.equal(events.includes('session.close'), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: busy Chrome without a debugging port returns an actionable error naming the PID and never connects', async () => {
  const home = makeTempDir('gwm-recover-noport-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    let verified = false;
    const { deps } = createFakeBrowserDeps(events, {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      readProcessCommandLine: async () => {
        events.push('readProcessCommandLine');
        return 'chrome --user-data-dir=/profile --no-first-run';
      },
      verifyCdpProfile: async () => {
        verified = true;
        return { ok: true, reason: 'match', ownerPid: 4242 };
      },
      connectOverCDP: async () => {
        events.push('connectOverCDP');
        throw new Error('must never connect');
      },
    });

    const res = await runRecover(
      { target: 'video', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.equal(res.backend, 'chrome-mcp');
    assert.match(res.actionRequired, /4242/);
    assert.match(res.actionRequired, /Close that Chrome window/);
    assert.equal(verified, false);
    assert.equal(events.includes('connectOverCDP'), false);
    assert.equal(events.includes('launchPlaywrightContext'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: failed CDP ownership verification returns an actionable error naming the PID and never connects', async () => {
  const home = makeTempDir('gwm-recover-verifyfail-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const { deps } = createFakeBrowserDeps(events, {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      readProcessCommandLine: async () =>
        'chrome --user-data-dir=/profile --remote-debugging-port=9555',
      verifyCdpProfile: async () => ({
        ok: false,
        reason: 'mismatch',
        actualProfileDir: '/tmp/other-account',
        ownerPid: null,
        listenerPids: [4242],
        error: null,
      }),
      connectOverCDP: async () => {
        events.push('connectOverCDP');
        throw new Error('must never connect');
      },
    });

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.match(res.actionRequired, /4242/);
    assert.match(res.actionRequired, /Close that Chrome window/);
    assert.equal(events.includes('connectOverCDP'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: catch-path diagnosis names a verified same-account holder and suggests retrying recover', async () => {
  const home = makeTempDir('gwm-recover-catch-holder-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    let profileChecks = 0;
    let launchCalls = 0;
    const { deps } = createFakeBrowserDeps(events, {
      // Preflight sees a free profile; the launch then loses the race to a verified chrome-mcp Chrome.
      isProfileInUse: async () =>
        profileChecks++ === 0 ? { inUse: false, pid: null } : { inUse: true, pid: 4242 },
      resolveCdpAttachTarget: async () => ({
        ok: true,
        reason: 'verified',
        port: 9333,
        ownerPid: 4242,
        error: null,
      }),
      launchPlaywrightContext: async () => {
        launchCalls += 1;
        throw new Error(
          'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
        );
      },
      connectOverCDP: async () => {
        events.push('connectOverCDP');
        throw new Error('must never connect from the diagnosis');
      },
    });

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.equal(res.backend, 'playwright');
    assert.equal(res.chatUrl, CHAT_URL);
    assert.match(res.error, /already in use/i);
    assert.match(res.actionRequired, /same account's Chrome/);
    assert.match(res.actionRequired, /in use by PID 4242/);
    assert.match(res.actionRequired, /CDP port 9333/);
    assert.match(res.actionRequired, /Retry recover/);
    assert.equal(profileChecks, 2);
    assert.equal(events.includes('connectOverCDP'), false);
    assert.equal(launchCalls, 1);
    assert.deepEqual(Object.keys(res).sort(), [
      'account',
      'actionRequired',
      'backend',
      'chatUrl',
      'error',
      'files',
      'prompt',
      'replyText',
      'status',
      'target',
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: catch-path diagnosis without a verified endpoint asks to close the window', async () => {
  const home = makeTempDir('gwm-recover-catch-unverified-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const { deps } = createFakeBrowserDeps([], {
      // Preflight sees a free profile; the catch path then finds an ordinary Chrome window.
      isProfileInUse: (() => {
        let checks = 0;
        return async () => (checks++ === 0 ? { inUse: false, pid: null } : { inUse: true, pid: 4242 });
      })(),
      resolveCdpAttachTarget: async () => ({
        ok: false,
        reason: 'no-debugging-port',
        port: null,
        ownerPid: 4242,
        error: null,
      }),
      launchPlaywrightContext: async () => {
        throw new Error(
          'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
        );
      },
    });

    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 50, pollMs: 10 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.match(res.actionRequired, /in use by PID 4242/);
    assert.match(res.actionRequired, /Close that Chrome window and retry recover/);
    assert.doesNotMatch(res.actionRequired, /same account/i);
    assert.doesNotMatch(res.actionRequired, /Retry recover/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: a chat that Gemini drops fails fast with a not-found error suggesting --account', async () => {
  const home = makeTempDir('gwm-recover-missing-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const page = createFakePage('about:blank');
    page.goto = async () => {
      page.setUrl('https://gemini.google.com/app');
    };
    const events = [];
    const { deps } = createFakeBrowserDeps(events, { page });

    const started = Date.now();
    const res = await runRecover(
      { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 40, pollMs: 10 },
      deps,
    );
    const elapsed = Date.now() - started;

    assert.equal(res.status, 'error');
    assert.match(res.error, /not found/i);
    assert.match(res.error, new RegExp(CHAT_ID));
    assert.match(res.actionRequired, /--account/);
    assert.equal(res.chatUrl, CHAT_URL);
    assert.equal(events.some((event) => event.startsWith('waitForGenerationResult')), false);
    assert.ok(elapsed < 2000, `expected a fast not-found failure, took ${elapsed}ms`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: auth_required and challenge_required map like generate', async () => {
  const home = makeTempDir('gwm-recover-auth-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });

    {
      const { deps } = createFakeBrowserDeps([], {
        inspectAuthState: async () => ({
          state: 'auth_required',
          emailHint: null,
          url: 'https://accounts.google.com/',
        }),
      });
      const res = await runRecover(
        { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 20, pollMs: 10 },
        deps,
      );
      assert.equal(res.status, 'auth_required');
      assert.equal(res.actionRequired, 'Account "default" is not signed in. Run auth login --account default.');
      assert.equal(res.chatUrl, CHAT_URL);
    }

    {
      const { deps } = createFakeBrowserDeps([], {
        inspectAuthState: async () => ({
          state: 'challenge_required',
          emailHint: null,
          url: 'https://gemini.google.com/challenge',
        }),
      });
      const res = await runRecover(
        { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 20, pollMs: 10 },
        deps,
      );
      assert.equal(res.status, 'challenge_required');
      assert.equal(
        res.actionRequired,
        'Verification challenge detected for account "default". Run auth login --account default to complete verification in Chrome.',
      );
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: quota, policy, timeout, and generation errors map like generate', async () => {
  const home = makeTempDir('gwm-recover-statuses-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const baseOpts = { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 20, pollMs: 10 };

    {
      const { deps } = createFakeBrowserDeps([], {
        waitForGenerationResult: async () => ({
          status: 'quota_exceeded',
          replyText: 'Daily limit reached',
          chatUrl: CHAT_URL,
          error: 'Daily limit reached',
        }),
      });
      const res = await runRecover(baseOpts, deps);
      assert.equal(res.status, 'quota_exceeded');
      assert.equal(res.replyText, 'Daily limit reached');
      assert.match(res.actionRequired, /quota/i);
    }

    {
      const { deps } = createFakeBrowserDeps([], {
        waitForGenerationResult: async () => ({
          status: 'policy_refused',
          replyText: 'Cannot create due to safety policy',
          chatUrl: CHAT_URL,
          error: 'Cannot create due to safety policy',
        }),
      });
      const res = await runRecover(baseOpts, deps);
      assert.equal(res.status, 'policy_refused');
      assert.match(res.actionRequired, /policy/i);
    }

    {
      const events = [];
      const { deps } = createFakeBrowserDeps(events, {
        waitForGenerationResult: async () => ({
          status: 'timeout',
          replyText: '',
          chatUrl: CHAT_URL,
          error: 'Timed out waiting',
        }),
      });
      const res = await runRecover(baseOpts, deps);
      assert.equal(res.status, 'timeout');
      assert.ok(events.some((event) => event.startsWith('captureDiagnostics:')));
      assert.match(res.actionRequired, /timed out/i);
    }

    {
      const { deps } = createFakeBrowserDeps([], {
        waitForGenerationResult: async () => ({
          status: 'error',
          replyText: 'Here is a text description instead.',
          chatUrl: CHAT_URL,
          error: 'Gemini returned a text-only response without generated media.',
        }),
      });
      const res = await runRecover(baseOpts, deps);
      assert.equal(res.status, 'error');
      assert.match(res.error, /text-only/i);
      assert.equal(res.replyText, 'Here is a text description instead.');
      assert.equal(res.chatUrl, CHAT_URL);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: a concurrent account lock is reported without touching any browser', async () => {
  const home = makeTempDir('gwm-recover-lock-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const lock = await acquireAccountLock(home, 'default', { command: 'generate:image' });
    try {
      const events = [];
      const { deps } = createFakeBrowserDeps(events);
      const res = await runRecover(
        { target: 'image', chatUrl: CHAT_URL, homeDir: home, chatUrlGraceMs: 20, pollMs: 10 },
        deps,
      );
      assert.equal(res.status, 'error');
      assert.match(res.error, /locked/i);
      assert.deepEqual(
        events.filter((event) => !event.startsWith('lock:')),
        [],
      );
    } finally {
      await lock.release();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover: CLI subprocess rejects an invalid --chat-url with one JSON line and a nonzero exit', () => {
  const home = makeTempDir('gwm-recover-cli-');
  try {
    const env = { ...process.env, GEMINI_WEB_MEDIA_HOME: home };

    const helpOut = spawnSync('node', [CLI_PATH, '--help'], { encoding: 'utf8', env });
    assert.equal(helpOut.status, 0);
    assert.match(helpOut.stdout, /recover/);
    assert.match(helpOut.stdout, /--chat-url/);

    const res = spawnSync(
      'node',
      [CLI_PATH, 'recover', '--chat-url', 'https://gemini.example.com/app/abc123', '--target', 'image'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(res.status, 0);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    const json = JSON.parse(lines[0]);
    assert.equal(json.status, 'error');
    assert.match(json.error, /chat url/i);

    const missing = spawnSync('node', [CLI_PATH, 'recover', '--target', 'image'], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(missing.status, 0);
    assert.equal(JSON.parse(missing.stdout.trim()).status, 'error');
    assert.match(JSON.parse(missing.stdout.trim()).error, /chat url/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
