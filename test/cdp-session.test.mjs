import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findChromeExecutable } from '../scripts/lib/chrome-launcher.mjs';
import { parseDebuggingPortFromCommandLine } from '../scripts/lib/cdp-endpoint.mjs';
import {
  createCdpDownloadSession,
  resolveCdpAttachTarget,
  withAttachedPage,
  withCdpBrowser,
} from '../scripts/lib/cdp-session.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCdpChannel(frameTreeResponse = null) {
  const handlers = new Map();
  const channel = {
    sent: [],
    detached: false,
    async send(method, params = {}) {
      channel.sent.push({ method, params });
      if (method === 'Page.getFrameTree' && frameTreeResponse) {
        return frameTreeResponse;
      }
      return {};
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    off(event, handler) {
      const list = handlers.get(event);
      if (!list) return;
      handlers.set(
        event,
        list.filter((fn) => fn !== handler),
      );
    },
    emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) {
        handler(payload);
      }
    },
    async detach() {
      channel.detached = true;
    },
  };
  return channel;
}

function createSessionHarness(opts = {}) {
  const browserCdp = createCdpChannel();
  const pageCdp = createCdpChannel({
    frameTree: {
      frame: { id: 'main-frame' },
      childFrames: [{ frame: { id: 'child-frame' }, childFrames: [] }],
    },
  });
  const page = { context: () => ({ newCDPSession: async () => pageCdp }) };
  const browser = { newBrowserCDPSession: async () => browserCdp };
  return { browserCdp, pageCdp, page, browser };
}

function downloadBehaviorCalls(browserCdp) {
  return browserCdp.sent.filter((call) => call.method === 'Browser.setDownloadBehavior');
}

test('cdp-endpoint: parseDebuggingPortFromCommandLine finds the last real flag value', () => {
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=9222'), 9222);
  assert.equal(
    parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=9333 --no-first-run --remote-debugging-port=9555'),
    9555,
  );
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=0'), null);
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=abc'), null);
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=70000'), null);
  assert.equal(parseDebuggingPortFromCommandLine('chrome'), null);
  assert.equal(parseDebuggingPortFromCommandLine(''), null);
  // The last occurrence wins even when it is unusable.
  assert.equal(
    parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=9222 --remote-debugging-port=0'),
    null,
  );
  // A flag embedded in another argument is not a real flag.
  assert.equal(parseDebuggingPortFromCommandLine('chrome --disk-cache-dir=/x/--remote-debugging-port=9222'), null);
  // Whole-argument quoting is still a real flag.
  assert.equal(parseDebuggingPortFromCommandLine('chrome "--remote-debugging-port=9444"'), 9444);
  // Chrome only accepts the `=` form.
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port 9444'), null);
  // A value with trailing garbage is not a valid port.
  assert.equal(parseDebuggingPortFromCommandLine('chrome --remote-debugging-port=9222x'), null);
});

test('cdp-session: resolveCdpAttachTarget reads the owner port and verifies ownership first', async () => {
  const calls = [];
  const ok = await resolveCdpAttachTarget('/tmp/profile', {
    ownerPid: 4242,
    readProcessCommandLine: async (pid) => {
      calls.push(`cmd:${pid}`);
      return 'chrome --user-data-dir=/tmp/profile --remote-debugging-port=9555';
    },
    verifyCdpProfile: async (port, profileDir) => {
      calls.push(`verify:${port}:${profileDir}`);
      return { ok: true, reason: 'match', ownerPid: 4242, listenerPids: [4242] };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.port, 9555);
  assert.equal(ok.ownerPid, 4242);
  assert.deepEqual(calls, ['cmd:4242', 'verify:9555:/tmp/profile']);

  const noPid = await resolveCdpAttachTarget('/tmp/profile', { ownerPid: null });
  assert.equal(noPid.ok, false);
  assert.equal(noPid.reason, 'no-owner-pid');

  const unreadable = await resolveCdpAttachTarget('/tmp/profile', {
    ownerPid: 4242,
    readProcessCommandLine: async () => {
      throw new Error('ps unavailable');
    },
  });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.reason, 'unreadable-command-line');
  assert.match(unreadable.error, /ps unavailable/);

  const noPort = await resolveCdpAttachTarget('/tmp/profile', {
    ownerPid: 4242,
    readProcessCommandLine: async () => 'chrome --user-data-dir=/tmp/profile',
    verifyCdpProfile: async () => {
      throw new Error('must not verify without a port');
    },
  });
  assert.equal(noPort.ok, false);
  assert.equal(noPort.reason, 'no-debugging-port');

  const rejected = await resolveCdpAttachTarget('/tmp/profile', {
    ownerPid: 4242,
    readProcessCommandLine: async () => 'chrome --user-data-dir=/tmp/profile --remote-debugging-port=9555',
    verifyCdpProfile: async () => ({
      ok: false,
      reason: 'mismatch',
      actualProfileDir: '/tmp/other',
      ownerPid: null,
      listenerPids: [4242],
      error: null,
    }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'verification-failed');
  assert.equal(rejected.port, 9555);
  assert.equal(rejected.verification.actualProfileDir, '/tmp/other');
});

test('cdp-session: download accepts only our tab frames, saves the finished file, and restores behavior', async () => {
  const { browserCdp, page, browser } = createSessionHarness();
  const session = await createCdpDownloadSession(browser, page, { timeoutMs: 2000 });
  const outDir = makeTempDir('gwm-cdp-out-');
  try {
    assert.ok(fs.existsSync(session.dir), 'session should create a private temp download dir');

    const result = await session.startDownload(page, { tag: 'button' }, {
      async clickControl(isDownloadStarted) {
        // A concurrent download in another tab must never satisfy this attempt.
        browserCdp.emit('Browser.downloadWillBegin', {
          guid: 'foreign-guid',
          frameId: 'other-tab-frame',
          suggestedFilename: 'someone-elses.png',
        });
        browserCdp.emit('Browser.downloadProgress', {
          guid: 'foreign-guid',
          state: 'completed',
          receivedBytes: 4,
          filePath: path.join(session.dir, 'foreign-guid'),
        });
        assert.equal(isDownloadStarted(), false);

        // A child frame of our own tab is ours.
        browserCdp.emit('Browser.downloadWillBegin', {
          guid: 'our-guid',
          frameId: 'child-frame',
          suggestedFilename: 'recovered.png',
        });
        assert.equal(isDownloadStarted(), true);
        fs.writeFileSync(path.join(session.dir, 'our-guid'), 'downloaded-bytes');
        browserCdp.emit('Browser.downloadProgress', {
          guid: 'our-guid',
          state: 'completed',
          receivedBytes: 16,
          filePath: path.join(session.dir, 'our-guid'),
        });
      },
    });

    assert.equal(result.suggestedFilename, 'recovered.png');
    const dest = path.join(outDir, 'recovered.png');
    await result.saveAs(dest);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'downloaded-bytes');

    const allowCalls = downloadBehaviorCalls(browserCdp).filter(
      (call) => call.params.behavior === 'allowAndName',
    );
    assert.equal(allowCalls.length, 1);
    assert.equal(allowCalls[0].params.downloadPath, session.dir);
    assert.equal(allowCalls[0].params.eventsEnabled, true);
  } finally {
    await session.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const restoreCalls = downloadBehaviorCalls(browserCdp).filter(
    (call) => call.params.behavior === 'default',
  );
  assert.equal(restoreCalls.length, 1);
  assert.equal(fs.existsSync(session.dir), false, 'close must remove the private temp dir');
  assert.equal(browserCdp.detached, true);
});

test('cdp-session: canceled downloads fail fast and close still restores behavior and removes the temp dir', async () => {
  const { browserCdp, page, browser } = createSessionHarness();
  const session = await createCdpDownloadSession(browser, page, { timeoutMs: 2000 });
  try {
    await assert.rejects(
      () =>
        session.startDownload(page, { tag: 'button' }, {
          async clickControl() {
            browserCdp.emit('Browser.downloadWillBegin', {
              guid: 'canceled-guid',
              frameId: 'main-frame',
              suggestedFilename: 'doomed.mp4',
            });
            browserCdp.emit('Browser.downloadProgress', {
              guid: 'canceled-guid',
              state: 'canceled',
              receivedBytes: 0,
            });
          },
        }),
      /canceled/i,
    );
  } finally {
    await session.close();
  }

  assert.equal(fs.existsSync(session.dir), false);
  assert.ok(downloadBehaviorCalls(browserCdp).some((call) => call.params.behavior === 'default'));
});

test('cdp-session: a download that never starts times out and still restores on close', async () => {
  const { browserCdp, page, browser } = createSessionHarness();
  const session = await createCdpDownloadSession(browser, page, { timeoutMs: 40 });
  try {
    await assert.rejects(
      () => session.startDownload(page, { tag: 'button' }, { clickControl: async () => {} }),
      /timed out/i,
    );
  } finally {
    await session.close();
  }
  assert.equal(fs.existsSync(session.dir), false);
  const restoreCalls = downloadBehaviorCalls(browserCdp).filter(
    (call) => call.params.behavior === 'default',
  );
  assert.equal(restoreCalls.length, 1);
});

test('cdp-session: a session that fails to start still removes its temp dir', async () => {
  const root = makeTempDir('gwm-cdp-fail-');
  const dir = path.join(root, 'dl');
  fs.mkdirSync(dir);
  try {
    await assert.rejects(
      () =>
        createCdpDownloadSession(
          {
            newBrowserCDPSession: async () => {
              throw new Error('cdp down');
            },
          },
          { context: () => ({ newCDPSession: async () => ({}) }) },
          { mkdtemp: async () => dir },
        ),
      /cdp down/,
    );
    assert.equal(fs.existsSync(dir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cdp-session: withAttachedPage opens its own tab and closes only that tab on success and on error', async () => {
  function createBrowser() {
    const events = [];
    const existingPage = {
      closeCalls: 0,
      url: () => 'https://gemini.google.com/app/existing',
      close: async () => {
        existingPage.closeCalls += 1;
        events.push('existing.close');
      },
    };
    const ownPage = {
      closeCalls: 0,
      async close() {
        ownPage.closeCalls += 1;
        events.push('own.close');
      },
    };
    const context = {
      pages: () => [existingPage],
      newPage: async () => {
        events.push('context.newPage');
        return ownPage;
      },
    };
    return { browser: { contexts: () => [context] }, existingPage, ownPage, events };
  }

  const success = createBrowser();
  const value = await withAttachedPage(success.browser, async (page) => {
    assert.equal(page, success.ownPage);
    return 'done';
  });
  assert.equal(value, 'done');
  assert.equal(success.ownPage.closeCalls, 1);
  assert.equal(success.existingPage.closeCalls, 0);

  const failure = createBrowser();
  await assert.rejects(
    withAttachedPage(failure.browser, async () => {
      throw new Error('wait failed');
    }),
    /wait failed/,
  );
  assert.equal(failure.ownPage.closeCalls, 1);
  assert.equal(failure.existingPage.closeCalls, 0);
});

test('cdp-session: withCdpBrowser disconnects on success and on failure without issuing any close command', async () => {
  const events = [];
  const browser = {
    closeCalls: 0,
    async close() {
      browser.closeCalls += 1;
      events.push('browser.close');
    },
  };
  const value = await withCdpBrowser(
    9555,
    async (connected) => {
      assert.equal(connected, browser);
      return 42;
    },
    {
      connectOverCDP: async (port) => {
        events.push(`connect:${port}`);
        return browser;
      },
    },
  );
  assert.equal(value, 42);
  assert.equal(browser.closeCalls, 1);
  assert.deepEqual(events, ['connect:9555', 'browser.close']);

  await assert.rejects(
    withCdpBrowser(
      9555,
      async () => {
        throw new Error('boom');
      },
      { connectOverCDP: async () => browser },
    ),
    /boom/,
  );
  assert.equal(browser.closeCalls, 2);
});

const REAL_CHROME_PATH = findChromeExecutable();
const skipRealChrome = !REAL_CHROME_PATH;

test(
  'cdp-session integration: a second CDP client is attached while a download succeeds and Chrome survives our disconnect',
  { skip: skipRealChrome, timeout: 120_000 },
  async () => {
    const { chromium } = await import('playwright');

    const server = http.createServer((req, res) => {
      if (req.url === '/existing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><head><title>Existing Tab</title></head>' +
            '<body><p id="marker">existing tab content</p></body></html>',
        );
        return;
      }
      if (req.url === '/chat') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><head><title>Recovered Chat</title></head>' +
            '<body><a href="/download" role="button">Download</a></body></html>',
        );
        return;
      }
      if (req.url === '/download') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="hello.bin"',
        });
        res.end('hello-bytes');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const httpPort = server.address().port;
    const baseUrl = `http://127.0.0.1:${httpPort}`;

    // Pick a free fixed debugging port so the launch command line names a usable port.
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const debugPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const userDataDir = makeTempDir('gwm-real-chrome-');
    const outputDir = makeTempDir('gwm-real-out-');
    let chrome = null;
    let secondClient = null;
    try {
      chrome = spawn(
        REAL_CHROME_PATH,
        [
          '--headless=new',
          `--user-data-dir=${userDataDir}`,
          `--remote-debugging-port=${debugPort}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-component-update',
          `${baseUrl}/existing`,
        ],
        { stdio: 'ignore' },
      );

      let ready = false;
      for (let i = 0; i < 150; i += 1) {
        try {
          const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // Keep polling until Chrome exposes its CDP endpoint.
        }
        await delay(100);
      }
      assert.ok(ready, 'throwaway Chrome did not expose CDP');

      const attachTarget = await resolveCdpAttachTarget(userDataDir, { ownerPid: chrome.pid });
      assert.equal(attachTarget.ok, true, `ownership verification failed: ${attachTarget.reason}`);
      assert.equal(attachTarget.port, debugPort);

      // The second CDP client stays attached for the whole download.
      secondClient = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
      const contextB = secondClient.contexts()[0];
      const existingPage = contextB.pages()[0];
      assert.ok(existingPage, 'second client should see the existing tab');
      const existingUrl = existingPage.url();
      assert.match(existingUrl, /\/existing$/);

      let files = [];
      const { downloadGeneratedMedia } = await import('../scripts/lib/gemini-ui.mjs');
      await withCdpBrowser(debugPort, async (browser) => {
        await withAttachedPage(browser, async (page) => {
          const session = await createCdpDownloadSession(browser, page, { timeoutMs: 30_000 });
          try {
            await page.goto(`${baseUrl}/chat`, { waitUntil: 'domcontentloaded' });
            files = await downloadGeneratedMedia(page, {
              target: 'image',
              outputDir,
              timeoutMs: 30_000,
              startDownload: session.startDownload,
            });
          } finally {
            await session.close();
          }
        });
      });

      assert.equal(files.length, 1);
      assert.equal(files[0].filename, 'hello.bin');
      assert.equal(files[0].sizeBytes, 'hello-bytes'.length);
      assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'hello-bytes');

      // The existing tab was never touched by the recovered session.
      assert.equal(existingPage.isClosed(), false);
      assert.equal(existingPage.url(), existingUrl);
      assert.equal(await existingPage.title(), 'Existing Tab');
      assert.equal(await existingPage.textContent('#marker'), 'existing tab content');

      // Our own tab was closed, so only the original tab remains.
      let pageCount = contextB.pages().length;
      for (let i = 0; i < 20 && pageCount !== 1; i += 1) {
        await delay(50);
        pageCount = contextB.pages().length;
      }
      assert.equal(pageCount, 1);

      // Disconnecting our client (browser.close on a connectOverCDP browser) must not end Chrome.
      assert.equal(chrome.exitCode, null);
      assert.doesNotThrow(() => process.kill(chrome.pid, 0));
      assert.equal(await existingPage.title(), 'Existing Tab');
    } finally {
      try {
        await secondClient?.close();
      } catch {
        // Best-effort cleanup only.
      }
      if (chrome && chrome.exitCode === null) {
        try {
          chrome.kill('SIGKILL');
        } catch {
          // Best-effort cleanup only.
        }
        await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), delay(5000)]);
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(outputDir, { recursive: true, force: true });
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  },
);
