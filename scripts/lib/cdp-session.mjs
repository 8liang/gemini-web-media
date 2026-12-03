import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDebuggingPortFromCommandLine, verifyCdpProfile } from './cdp-endpoint.mjs';
import { readProcessCommandLine } from './chrome-launcher.mjs';

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const TEMP_DIR_PREFIX = path.join(os.tmpdir(), 'gemini-web-media-cdp-dl-');

/**
 * Resolve the CDP endpoint of the Chrome that currently owns `profileDir`.
 *
 * The owner PID comes from the profile's `SingletonLock`, but a lock alone is not proof that the
 * Chrome listening on a port belongs to this account. Read the owner's real
 * `--remote-debugging-port`, then verify profile ownership before returning anything attachable.
 */
export async function resolveCdpAttachTarget(profileDir, opts = {}) {
  const ownerPid = Number.isInteger(opts?.ownerPid) && opts.ownerPid > 0 ? opts.ownerPid : null;
  if (!ownerPid) {
    return {
      ok: false,
      reason: 'no-owner-pid',
      port: null,
      ownerPid: null,
      commandLine: null,
      verification: null,
      error: 'The profile lock does not name a live Chrome PID.',
    };
  }

  const readCommandLine = opts.readProcessCommandLine ?? readProcessCommandLine;
  let commandLine;
  try {
    commandLine = await readCommandLine(ownerPid);
  } catch (err) {
    return {
      ok: false,
      reason: 'unreadable-command-line',
      port: null,
      ownerPid,
      commandLine: null,
      verification: null,
      error: err?.message ?? String(err),
    };
  }

  const port = parseDebuggingPortFromCommandLine(commandLine);
  if (port === null) {
    return {
      ok: false,
      reason: 'no-debugging-port',
      port: null,
      ownerPid,
      commandLine,
      verification: null,
      error: `Chrome (PID ${ownerPid}) was not started with a usable --remote-debugging-port.`,
    };
  }

  const verify = opts.verifyCdpProfile ?? verifyCdpProfile;
  const verification = await verify(port, profileDir, opts.verifyDeps ?? {});
  if (!verification?.ok) {
    return {
      ok: false,
      reason: 'verification-failed',
      port,
      ownerPid,
      commandLine,
      verification,
      error:
        verification?.error ??
        `Could not prove that Chrome on CDP port ${port} uses profile "${profileDir}".`,
    };
  }

  return {
    ok: true,
    reason: 'verified',
    port,
    ownerPid: Number.isInteger(verification.ownerPid) ? verification.ownerPid : ownerPid,
    commandLine,
    verification,
    error: null,
  };
}

/**
 * Connect to an already running Chrome over CDP.
 */
export async function connectToCdpBrowser(port, deps = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CDP port: ${port}`);
  }
  const pw = deps?.playwrightMod ?? (await import('playwright'));
  const chromium = pw?.chromium ?? pw?.default?.chromium;
  if (!chromium || typeof chromium.connectOverCDP !== 'function') {
    throw new Error('Playwright chromium.connectOverCDP is unavailable');
  }
  return chromium.connectOverCDP(`http://127.0.0.1:${port}`);
}

/**
 * Run `fn` with a CDP-connected browser and always disconnect afterwards.
 *
 * Measured with Playwright 1.65.1: closing a `connectOverCDP` browser only detaches this client;
 * the user's Chrome and every other CDP client stay alive. Never send `Browser.close` and never
 * kill the Chrome PID.
 */
export async function withCdpBrowser(port, fn, deps = {}) {
  const connect =
    typeof deps?.connectOverCDP === 'function'
      ? deps.connectOverCDP
      : (value) => connectToCdpBrowser(value, deps);
  const browser = await connect(port);
  try {
    return await fn(browser);
  } finally {
    try {
      await browser?.close?.();
    } catch {
      // Best-effort disconnect; the caller's result or error must be preserved.
    }
  }
}

/**
 * Open a NEW tab in the attached browser's default context and close only that tab.
 * Existing tabs may belong to another agent and are never navigated, closed, or otherwise touched.
 */
export async function withAttachedPage(browser, fn) {
  if (!browser || typeof browser !== 'object') {
    throw new Error('An attached browser is required');
  }
  const contexts = typeof browser.contexts === 'function' ? browser.contexts() : [];
  let context = contexts[0] ?? null;
  let createdContext = false;
  if (!context) {
    if (typeof browser.newContext !== 'function') {
      throw new Error('The attached browser has no default context');
    }
    context = await browser.newContext();
    createdContext = true;
  }

  const page = await context.newPage();
  try {
    return await fn(page, context);
  } finally {
    try {
      await page.close();
    } catch {
      // Ignore a page that was already closed by the caller.
    }
    if (createdContext) {
      try {
        await context.close();
      } catch {
        // Ignore context close failures on disconnect.
      }
    }
  }
}

function addFrameTreeIds(frameIds, node) {
  if (!node?.frame?.id) {
    return;
  }
  frameIds.add(node.frame.id);
  for (const child of node.childFrames ?? []) {
    addFrameTreeIds(frameIds, child);
  }
}

/**
 * CDP download transport for an attached browser.
 *
 * Several CDP clients (for example @playwright/mcp) may share one Chrome, and the last
 * `Browser.setDownloadBehavior` wins, so Playwright's `download` event is unreliable here.
 * Instead this session names the download by guid into a private temp directory, accepts progress
 * only for frames that belong to our own tab, and restores Chrome's default behavior on close.
 */
export async function createCdpDownloadSession(browser, page, opts = {}) {
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') {
    throw new Error('browser.newBrowserCDPSession is unavailable');
  }
  const context = typeof page?.context === 'function' ? page.context() : null;
  if (!context || typeof context.newCDPSession !== 'function') {
    throw new Error('A page in a Chromium CDP context is required');
  }

  const timeoutMs =
    Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const fsPromises = opts?.fs ?? fs.promises;
  const tempDir = await (opts?.mkdtemp ?? ((prefix) => fsPromises.mkdtemp(prefix)))(TEMP_DIR_PREFIX);

  let browserCdp;
  let pageCdp;
  try {
    browserCdp = await browser.newBrowserCDPSession();
    pageCdp = await context.newCDPSession(page);
  } catch (err) {
    // The session never starts, so no close() will run; clean the temp dir here.
    try {
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the private temp directory.
    }
    throw err;
  }

  const frameIds = new Set();
  try {
    const tree = await pageCdp.send('Page.getFrameTree');
    addFrameTreeIds(frameIds, tree?.frameTree);
    // Frame lifecycle events need the Page domain enabled; they only add descendants of our tab.
    await pageCdp.send('Page.enable');
  } catch {
    // Frame-tree reads are best-effort; the main frame is normally already known.
  }

  let activeAttempt = null;
  const attemptsByGuid = new Map();

  const settleAttempt = (attempt, error, filePath) => {
    if (attempt.settled) return;
    attempt.settled = true;
    if (attempt.timer) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
    if (attempt.guid) {
      attemptsByGuid.delete(attempt.guid);
    }
    if (activeAttempt === attempt) {
      activeAttempt = null;
    }
    if (error) {
      attempt.reject(error);
    } else {
      attempt.resolve(filePath);
    }
  };

  const handleWillBegin = (event) => {
    const attempt = activeAttempt;
    if (!attempt || attempt.settled) return;
    // A concurrent download in another tab must never satisfy this attempt.
    if (!event?.guid || !frameIds.has(event.frameId)) return;
    if (attempt.guid) return;
    attempt.guid = event.guid;
    attempt.suggestedFilename =
      typeof event.suggestedFilename === 'string' ? event.suggestedFilename : '';
    attempt.started = true;
    attemptsByGuid.set(event.guid, attempt);
  };

  const handleProgress = (event) => {
    const attempt = event?.guid ? attemptsByGuid.get(event.guid) : null;
    if (!attempt || attempt.settled) return;
    if (event.state === 'completed') {
      const filePath =
        typeof event.filePath === 'string' && event.filePath.length > 0
          ? event.filePath
          : path.join(tempDir, event.guid);
      settleAttempt(attempt, null, filePath);
    } else if (event.state === 'canceled') {
      const label = attempt.suggestedFilename ? ` (${attempt.suggestedFilename})` : '';
      settleAttempt(attempt, new Error(`Browser canceled the download${label}.`));
    }
  };

  const handleFrameAttached = (event) => {
    if (event?.frameId && event?.parentFrameId && frameIds.has(event.parentFrameId)) {
      frameIds.add(event.frameId);
    }
  };

  browserCdp.on('Browser.downloadWillBegin', handleWillBegin);
  browserCdp.on('Browser.downloadProgress', handleProgress);
  pageCdp.on('Page.frameAttached', handleFrameAttached);

  /**
   * Start one download through the shared native button click, then wait for it to finish.
   * Returns `{ suggestedFilename, saveAs }` for `downloadGeneratedMedia`.
   */
  async function startDownload(_page, _button, ctx = {}) {
    if (typeof ctx.clickControl !== 'function') {
      throw new Error('startDownload requires a clickControl callback');
    }
    if (activeAttempt) {
      throw new Error('A download is already in progress for this session');
    }

    const attempt = {
      started: false,
      guid: null,
      suggestedFilename: '',
      settled: false,
      timer: null,
      promise: null,
      resolve: null,
      reject: null,
    };
    attempt.promise = new Promise((resolve, reject) => {
      attempt.resolve = resolve;
      attempt.reject = reject;
    });
    attempt.promise.catch(() => {});
    attempt.timer = setTimeout(() => {
      settleAttempt(
        attempt,
        new Error(`Timed out after ${timeoutMs}ms waiting for the browser download to finish.`),
      );
    }, timeoutMs);
    activeAttempt = attempt;

    try {
      // Another CDP client may have overridden the download behavior since the last click,
      // so re-arm ours immediately before every click.
      await browserCdp.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: tempDir,
        eventsEnabled: true,
      });
      await ctx.clickControl(() => attempt.started);
      const filePath = await attempt.promise;
      return {
        suggestedFilename: attempt.suggestedFilename,
        saveAs: async (dest) => {
          await fsPromises.copyFile(filePath, dest);
        },
      };
    } catch (err) {
      settleAttempt(attempt, err);
      throw err;
    }
  }

  let closed = false;

  /**
   * Restore Chrome's default download behavior and remove the private temp directory.
   * Safe to call on success and on failure, and safe to call more than once.
   */
  async function close() {
    if (closed) return;
    closed = true;
    if (activeAttempt) {
      settleAttempt(activeAttempt, new Error('The CDP download session was closed.'));
    }
    try {
      await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    } catch {
      // Chrome may already be gone; cleanup must still continue.
    }
    try {
      browserCdp.off('Browser.downloadWillBegin', handleWillBegin);
      browserCdp.off('Browser.downloadProgress', handleProgress);
      pageCdp.off('Page.frameAttached', handleFrameAttached);
    } catch {
      // Listeners disappear with the session; ignore detach races.
    }
    try {
      await pageCdp.detach?.();
    } catch {
      // Ignore.
    }
    try {
      await browserCdp.detach?.();
    } catch {
      // Ignore.
    }
    try {
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the private temp directory.
    }
  }

  return {
    dir: tempDir,
    startDownload,
    close,
  };
}
