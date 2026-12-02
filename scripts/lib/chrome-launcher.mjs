import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CHROME_CANDIDATE_PATHS, GEMINI_URL } from './constants.mjs';

const DEFAULT_LOGIN_TIMEOUT_MS = 600_000;

/**
 * Parse the Chrome `SingletonLock` target (`<hostname>-<pid>`) into its PID.
 */
export function parseSingletonLockPid(target) {
  if (typeof target !== 'string') {
    return null;
  }
  const match = target.trim().match(/-(\d+)$/);
  if (!match) {
    return null;
  }
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Detect whether a Chrome instance is already using `profileDir`.
 * Chrome writes a `SingletonLock` symlink (`<hostname>-<pid>`); a live PID means the profile is busy.
 */
export async function isProfileInUse(profileDir, deps = {}) {
  const readlink = deps.readlink ?? ((target) => fs.promises.readlink(target));
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  let target;
  try {
    target = await readlink(path.join(profileDir, 'SingletonLock'));
  } catch {
    return { inUse: false, pid: null };
  }

  const pid = parseSingletonLockPid(target);
  if (!pid) {
    return { inUse: false, pid: null };
  }
  try {
    kill(pid, 0);
    return { inUse: true, pid };
  } catch (err) {
    return err?.code === 'EPERM' ? { inUse: true, pid } : { inUse: false, pid: null };
  }
}

/**
 * Locate the native Google Chrome executable, honoring `GEMINI_CHROME_PATH` or OS candidate paths.
 */
export function findChromeExecutable(env = process.env, deps = {}) {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const platform = deps.platform ?? process.platform;

  const override = env?.GEMINI_CHROME_PATH;
  if (typeof override === 'string' && override.trim().length > 0) {
    const candidate = override.trim();
    return existsSync(candidate) ? candidate : null;
  }

  const candidates = [...(CHROME_CANDIDATE_PATHS[platform] ?? [])];
  if (platform === 'win32' && typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim().length > 0) {
    candidates.push(path.win32.join(env.LOCALAPPDATA.trim(), 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Check whether the `playwright` package and its Chromium launcher are importable.
 */
export async function isPlaywrightAvailable(deps = {}) {
  const importPlaywright = deps.importPlaywright ?? (() => import('playwright'));
  try {
    const mod = await importPlaywright();
    const chromium = mod?.chromium ?? mod?.default?.chromium;
    return Boolean(chromium && typeof chromium.launchPersistentContext === 'function');
  } catch {
    return false;
  }
}

/**
 * Spawn stock Google Chrome (zero automation or CDP flags) for user-owned manual Google login.
 */
export async function spawnNativeChromeForLogin(opts) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Options object is required');
  }
  const {
    chromePath,
    profileDir,
    url = GEMINI_URL,
    timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
    spawnFn = spawn,
    onMessage,
  } = opts;

  if (typeof chromePath !== 'string' || chromePath.trim().length === 0) {
    throw new Error('chromePath must be a non-empty string');
  }
  if (typeof profileDir !== 'string' || profileDir.trim().length === 0) {
    throw new Error('profileDir must be a non-empty string');
  }
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new Error('url must be a non-empty string');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }

  if (!opts.spawnFn) {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  }

  const args = [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    url,
  ];

  if (typeof onMessage === 'function') {
    onMessage(
      `Opened native Chrome for manual login (${url}). Complete Google sign-in and close the Chrome window to continue.`,
    );
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(chromePath, args, { stdio: 'ignore' });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let timedOut = false;
    let timeoutTimer = null;
    let killGraceTimer = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      child.removeListener?.('close', onClose);
      child.removeListener?.('exit', onExit);
      child.removeListener?.('error', onError);
    };

    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: typeof code === 'number' ? code : null,
        timedOut,
      });
    };

    const onClose = (code) => finish(code);
    const onExit = (code) => finish(code);
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    child.once('error', onError);
    child.once('close', onClose);
    child.once('exit', onExit);

    const graceMs = opts.killGraceMs ?? Math.min(2000, Math.max(25, Math.floor(timeoutMs / 2)));
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill?.('SIGTERM');
      } catch {
        // Ignore kill error if process already exited.
      }
      if (settled) return;
      killGraceTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill?.('SIGKILL');
        } catch {
          // Ignore kill error.
        }
        finish(null);
      }, graceMs);
    }, timeoutMs);
  });
}

/**
 * Launch a persistent Playwright Chrome context while preserving real macOS Keychain access.
 */
export async function launchPlaywrightContext(opts) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Options object is required');
  }
  const { profileDir, headed = false, playwrightMod } = opts;
  if (typeof profileDir !== 'string' || profileDir.trim().length === 0) {
    throw new Error('profileDir must be a non-empty string');
  }

  const pw = playwrightMod ?? (await import('playwright'));
  const chromium = pw?.chromium ?? pw?.default?.chromium;
  if (!chromium || typeof chromium.launchPersistentContext !== 'function') {
    throw new Error('Playwright chromium.launchPersistentContext is unavailable');
  }

  return chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: !headed,
    acceptDownloads: true,
    ignoreDefaultArgs: ['--use-mock-keychain'],
  });
}
