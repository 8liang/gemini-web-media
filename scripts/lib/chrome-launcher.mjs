import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { CHROME_CANDIDATE_PATHS, GEMINI_URL } from './constants.mjs';

const DEFAULT_LOGIN_TIMEOUT_MS = 600_000;
const execFileAsync = promisify(execFile);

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
 * Chrome writes a `SingletonLock` symlink (`<hostname>-<pid>`). A live PID only counts when its command
 * line still references this profile, so a reused PID from an unrelated process does not block generation.
 */
export async function isProfileInUse(profileDir, deps = {}) {
  const readlink = deps.readlink ?? ((target) => fs.promises.readlink(target));
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const getCommandLine = deps.getCommandLine ?? readProcessCommandLine;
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
  } catch (err) {
    if (err?.code !== 'EPERM') {
      return { inUse: false, pid: null };
    }
  }

  let commandLine;
  try {
    commandLine = await getCommandLine(pid);
  } catch {
    // If the process command line cannot be read, stay conservative and treat the profile as busy.
    return { inUse: true, pid };
  }
  if (typeof commandLine !== 'string' || commandLine.trim().length === 0) {
    return { inUse: true, pid };
  }
  return commandLineReferencesProfile(commandLine, profileDir)
    ? { inUse: true, pid }
    : { inUse: false, pid: null };
}

/**
 * Read the `--user-data-dir` value from an argument list, supporting both flag forms.
 */
export function parseUserDataDirFromArgs(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] ?? '');
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length);
      return value.length > 0 ? value : null;
    }
    if (arg === '--user-data-dir') {
      const value = String(list[i + 1] ?? '');
      return value.length > 0 && !value.startsWith('--') ? value : null;
    }
  }
  return null;
}

const USER_DATA_DIR_FLAG = '--user-data-dir';
// `ps` output ends with `\n` (or `\r\n`), and a bare word after the path is a path continuation.
const URL_ARG_RE = /^(?:https?|file|about|chrome|chrome-extension|edge|devtools|data):/i;

/**
 * Find the last `--user-data-dir` that starts a real argument. Chrome uses the last value.
 */
function findLastUserDataDirFlag(text) {
  let lastAt = -1;
  let from = 0;
  while (true) {
    const at = text.indexOf(USER_DATA_DIR_FLAG, from);
    if (at === -1) {
      return lastAt;
    }
    from = at + USER_DATA_DIR_FLAG.length;
    // Reject flags embedded in another argument (`--disk-cache-dir=/x/--user-data-dir=/p`).
    const prev = at === 0 ? '' : text[at - 1];
    if (at !== 0 && !/[\s"']/.test(prev)) {
      continue;
    }
    lastAt = at;
  }
}

/**
 * Read the raw value after the flag, including whitespace inside the path.
 */
function readUserDataDirValue(text, flagAt) {
  let i = flagAt + USER_DATA_DIR_FLAG.length;
  if (text[i] === '=') {
    i += 1;
  } else if (text[i] === ' ' || text[i] === '\t') {
    while (text[i] === ' ' || text[i] === '\t') {
      i += 1;
    }
  } else {
    return null;
  }

  const quote = text[i] === '"' || text[i] === "'" ? text[i] : null;
  if (quote) {
    const end = text.indexOf(quote, i + 1);
    return end === -1 ? null : { value: text.slice(i + 1, end), quote, end: end + 1 };
  }

  const rest = text.slice(i);
  // Only stop at a real Chrome flag (`--`) or Chrome's URL argument: an unquoted `ps` value may
  // contain " -x", and cutting there would report a profile path that does not exist.
  const boundary = rest.search(
    /\s+(?:--[A-Za-z]|(?:https?|file|about|chrome|chrome-extension|edge|devtools|data):)/i,
  );
  const raw = boundary === -1 ? rest : rest.slice(0, boundary);
  // Whole-argument quoting (`"--user-data-dir=C:\g\work"`) leaves a closing quote in the value.
  return { value: raw.replace(/["']$/, '').trim(), quote: null, end: i + raw.length };
}

/**
 * Read the `--user-data-dir` value directly from a raw command-line string.
 * Scans the raw text rather than tokenizing, because `ps` does not quote paths containing spaces.
 */
export function parseUserDataDirFromCommandString(commandLine) {
  const text = String(commandLine ?? '').replace(/\s+$/, '');
  const flagAt = findLastUserDataDirFlag(text);
  if (flagAt === -1) {
    return null;
  }
  const parsed = readUserDataDirValue(text, flagAt);
  if (!parsed || parsed.value.length === 0) {
    return null;
  }
  return parsed.value;
}

function normalizeProfilePath(dir, pathApi, caseInsensitive) {
  const resolved = pathApi.resolve(String(dir ?? '').trim()).replace(/[\\/]+$/, '');
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

/**
 * Check whether a process command line uses `profileDir` as its `--user-data-dir`.
 *
 * This compares the raw string instead of tokenizing it: `ps` joins arguments with spaces and does
 * not quote them, so a profile path containing whitespace (`/x/My Data/work`) would otherwise be
 * truncated. The value must match the whole flag, so `/p/work` never matches `/p/work-2`,
 * `/p/work/nested`, `/p/work 2`, a backup copy, or `--disk-cache-dir=/p/work`.
 */
export function commandLineReferencesProfile(commandLine, profileDir, platform = process.platform) {
  // Resolve with the target platform's rules so Windows paths are comparable when inspected cross-platform.
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const caseInsensitive = platform === 'win32' || platform === 'darwin';
  const expected = normalizeProfilePath(profileDir, pathApi, caseInsensitive);
  if (expected.length === 0) {
    return true;
  }
  // Trailing newlines come from `ps`/PowerShell and must not hide a flag in last position.
  const trimmed = String(commandLine ?? '').replace(/\s+$/, '');
  const haystack = caseInsensitive ? trimmed.toLowerCase() : trimmed;
  const flagAt = findLastUserDataDirFlag(haystack);
  if (flagAt === -1) {
    return false;
  }
  // Whole-argument quoting (`"--user-data-dir=X"`) puts the opening quote before the flag.
  const beforeFlag = flagAt === 0 ? '' : haystack[flagAt - 1];
  const quoteBeforeFlag = beforeFlag === '"' || beforeFlag === "'" ? beforeFlag : null;

  let i = flagAt + USER_DATA_DIR_FLAG.length;
  if (haystack[i] === '=') {
    i += 1;
  } else if (haystack[i] === ' ' || haystack[i] === '\t') {
    while (haystack[i] === ' ' || haystack[i] === '\t') {
      i += 1;
    }
  } else {
    return false;
  }

  // Value quoting (`--user-data-dir="X"`) puts the opening quote after the flag.
  const openQuote = haystack[i] === '"' || haystack[i] === "'" ? haystack[i] : null;
  if (openQuote) {
    i += 1;
  }
  const quote = openQuote ?? quoteBeforeFlag;

  // Compare in place instead of extracting a value first: extracting would truncate a path that
  // contains " -x", because `ps` does not quote arguments and the dash looks like a flag.
  if (!haystack.startsWith(expected, i)) {
    return false;
  }
  i += expected.length;
  // Tolerate trailing separators, but not a deeper path segment (`/p/work/nested`).
  while (haystack[i] === '/' || haystack[i] === '\\') {
    i += 1;
  }

  if (quote) {
    // A quoted value ends at the matching quote; anything else means it was a longer path.
    return haystack[i] === quote;
  }

  const next = haystack[i];
  if (next === undefined) {
    return true;
  }
  if (next === '"' || next === "'") {
    // The next argument is quoted (for example Chrome's URL).
    return true;
  }
  if (!/\s/.test(next)) {
    return false;
  }

  const rest = haystack.slice(i).replace(/^\s+/, '');
  if (rest.length === 0) {
    return true;
  }
  if (rest.startsWith('"') || rest.startsWith("'")) {
    return true;
  }
  // Another flag (`--remote-debugging-port`) or Chrome's URL argument may follow. Chrome flags use
  // `--`, so on POSIX a single-dash token is treated as a path continuation (`work -old`); on
  // Windows an unquoted value cannot contain a space, so it must be a separate argument.
  const flagRe = platform === 'win32' ? /^-{1,2}[A-Za-z]/ : /^--[A-Za-z]/;
  if (flagRe.test(rest) || URL_ARG_RE.test(rest)) {
    return true;
  }
  // Anything else is a path continuation (`/p/work 2`, `work - Copy`, `work -old`), so the profile
  // differs even when the expected path itself contains whitespace.
  return false;
}

/**
 * `ps` escapes non-ASCII bytes unless the locale is UTF-8, which would hide a Chinese profile path.
 */
function resolveUtf8Locale(env) {
  if (process.platform === 'darwin') {
    // macOS always ships en_US.UTF-8; LC_CTYPE/LANG values such as "UTF-8" are not valid locales.
    return 'en_US.UTF-8';
  }
  for (const key of ['LC_ALL', 'LC_CTYPE', 'LANG']) {
    const value = String(env?.[key] ?? '');
    if (/utf-?8/i.test(value)) {
      return value;
    }
  }
  return 'C.UTF-8';
}

/**
 * Read a live process's full command line, using platform-native tooling.
 */
export async function readProcessCommandLine(pid, deps = {}) {
  const run = deps.execFile ?? execFileAsync;
  const env = deps.env ?? process.env;
  if (process.platform === 'win32') {
    const { stdout } = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        // Windows PowerShell writes redirected output in the console code page (for example CP936),
        // which execFile decodes as UTF-8 and would garble a `C:\Users\张三\...` profile path.
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ` +
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { windowsHide: true },
    );
    return stdout;
  }
  const { stdout } = await run('ps', ['-p', String(pid), '-ww', '-o', 'command='], {
    env: { ...env, LC_ALL: resolveUtf8Locale(env) },
  });
  return stdout;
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
