import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findChromeExecutable,
  isPlaywrightAvailable,
  isProfileInUse,
  parseSingletonLockPid,
  commandLineReferencesProfile,
  spawnNativeChromeForLogin,
  launchPlaywrightContext,
  readProcessCommandLine,
} from '../scripts/lib/chrome-launcher.mjs';
import {
  classifyPageState,
  classifyResponseOutcome,
  parseAccountHint,
  isChatClean,
  inspectAuthState,
  ensureNewChat,
  selectCreationTool,
  submitVerbatimPrompt,
  waitForGenerationResult,
  downloadGeneratedMedia,
  captureDiagnostics,
} from '../scripts/lib/gemini-ui.mjs';
import { GEMINI_URL } from '../scripts/lib/constants.mjs';

function makeLocator(getElements) {
  function build(index = null) {
    const resolveList = () => {
      const list = getElements();
      if (index === null) {
        return list;
      }
      return index >= 0 && index < list.length ? [list[index]] : [];
    };

    return {
      first() {
        return build(0);
      },
      last() {
        const list = getElements();
        return build(list.length > 0 ? list.length - 1 : 0);
      },
      nth(i) {
        return build(i);
      },
      async count() {
        return resolveList().length;
      },
      async isVisible() {
        const el = resolveList()[0];
        return Boolean(el && el.visible !== false);
      },
      async isEnabled() {
        const el = resolveList()[0];
        return Boolean(el && el.visible !== false && !el.disabled);
      },
      async isDisabled() {
        const el = resolveList()[0];
        return Boolean(el && el.disabled);
      },
      async getAttribute(name) {
        const el = resolveList()[0];
        if (!el) return null;
        if (name === 'aria-label') return el.ariaLabel ?? el.name ?? null;
        if (name === 'aria-disabled') return el.disabled ? 'true' : null;
        return el.attributes?.[name] ?? null;
      },
      async innerText() {
        const el = resolveList()[0];
        return el?.text ?? '';
      },
      async textContent() {
        const el = resolveList()[0];
        return el?.text ?? '';
      },
      async inputValue() {
        const el = resolveList()[0];
        if (el?.isContentEditable) {
          throw new Error('Not an input element');
        }
        return el?.value ?? '';
      },
      async click() {
        const el = resolveList()[0];
        if (!el) throw new Error('Element not found for click');
        if (el.disabled) throw new Error('Element is disabled');
        // Like Playwright, a click moves the mouse over the element first.
        await el.onHover?.();
        await el.onClick?.();
      },
      async hover() {
        const el = resolveList()[0];
        if (!el) throw new Error('Element not found for hover');
        await el.onHover?.();
      },
      async scrollIntoViewIfNeeded() {
        const el = resolveList()[0];
        if (!el) throw new Error('Element not found for scrollIntoViewIfNeeded');
        await el.onScrollIntoView?.();
      },
      async fill(value) {
        const el = resolveList()[0];
        if (!el) throw new Error('Element not found for fill');
        el.value = value;
        el.filledCalls = (el.filledCalls ?? 0) + 1;
        await el.onFill?.(value);
      },
      async press(key) {
        const el = resolveList()[0];
        if (!el) throw new Error('Element not found for press');
        el.pressedKeys = [...(el.pressedKeys ?? []), key];
        await el.onPress?.(key);
      },
      async ariaSnapshot() {
        const el = resolveList()[0];
        return el?.ariaSnapshotText ?? '';
      },
      locator(subSelector) {
        return makeLocator(() => {
          const parent = resolveList()[0];
          if (!parent || !Array.isArray(parent.children)) return [];
          return matchSelector(parent.children, subSelector);
        });
      },
      getByRole(role, opts = {}) {
        return makeLocator(() => {
          const parent = resolveList()[0];
          const pool = parent?.children ?? [];
          return matchRole(pool, role, opts);
        });
      },
    };
  }
  return build(null);
}

function flattenTreeWithAncestors(elements, ancestors = []) {
  const result = [];
  for (const el of elements) {
    if (!el) continue;
    result.push({ el, ancestors });
    if (Array.isArray(el.children) && el.children.length > 0) {
      result.push(...flattenTreeWithAncestors(el.children, [...ancestors, el]));
    }
  }
  return result;
}

function flattenTree(elements) {
  return flattenTreeWithAncestors(elements).map((entry) => entry.el);
}

function getElementAttr(el, attrName) {
  if (!el) return null;
  if (attrName === 'aria-label') return el.ariaLabel ?? el.name ?? el.attributes?.['aria-label'] ?? null;
  if (attrName === 'role') return el.role ?? el.attributes?.role ?? null;
  if (attrName === 'alt') return el.alt ?? el.attributes?.alt ?? null;
  return el.attributes?.[attrName] ?? el[attrName] ?? null;
}

function matchesSimpleSelector(el, token) {
  if (!token) return false;
  if (el.selectors?.includes(token)) return true;

  let rest = token;
  const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    const expectedTag = tagMatch[1];
    if (el.tag !== expectedTag) return false;
    rest = rest.slice(expectedTag.length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const clsMatch = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!clsMatch) return false;
      const cls = clsMatch[1];
      const classes = String(el.className ?? el.attributes?.class ?? '').split(/\s+/);
      if (!classes.includes(cls)) return false;
      rest = rest.slice(clsMatch[0].length);
      continue;
    }

    const attrMatch = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)"(?:\s+(i))?)?\]/);
    if (!attrMatch) return false;
    const [, attrName, op, expectedVal, caseFlag] = attrMatch;
    const actualRaw = getElementAttr(el, attrName);
    if (actualRaw === null || actualRaw === undefined) return false;
    if (op) {
      const actual = caseFlag ? String(actualRaw).toLowerCase() : String(actualRaw);
      const expected = caseFlag ? expectedVal.toLowerCase() : expectedVal;
      if (op === '=' && actual !== expected) return false;
      if (op === '*=' && !actual.includes(expected)) return false;
    }
    rest = rest.slice(attrMatch[0].length);
  }

  return true;
}

function matchSelector(elements, selector) {
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const { el, ancestors } of flattenTreeWithAncestors(elements)) {
    const matched = parts.some((part) => {
      if (el.selectors?.includes(part)) return true;
      const tokens = part.match(/(?:[^\s\[]+|\[[^\]]*\])+/g) ?? [];
      if (tokens.length === 0) return false;
      if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
      if (tokens.length === 1) return true;
      let ancestorIdx = ancestors.length - 1;
      for (let t = tokens.length - 2; t >= 0; t -= 1) {
        let found = false;
        while (ancestorIdx >= 0) {
          if (matchesSimpleSelector(ancestors[ancestorIdx], tokens[t])) {
            found = true;
            ancestorIdx -= 1;
            break;
          }
          ancestorIdx -= 1;
        }
        if (!found) return false;
      }
      return true;
    });
    if (matched) out.push(el);
  }
  return out;
}

function matchName(candidate, expected, exact = false) {
  if (expected === undefined) return true;
  if (typeof candidate !== 'string') return false;
  if (expected instanceof RegExp) return expected.test(candidate);
  if (exact) return candidate === expected;
  return candidate.toLowerCase().includes(String(expected).toLowerCase());
}

function matchRole(elements, role, opts = {}) {
  return flattenTree(elements).filter((el) => {
    if (el.visible === false) return false;
    if (el.role !== role) return false;
    return matchName(el.name ?? el.ariaLabel ?? el.text ?? '', opts.name, opts.exact);
  });
}

function createFakePage(initial = {}) {
  const emitter = new EventEmitter();
  const state = {
    url: initial.url ?? GEMINI_URL,
    bodyText: initial.bodyText ?? '',
    elements: initial.elements ?? [],
    ariaSnapshotText: initial.ariaSnapshotText ?? '- document:\n  - textbox "问问 Gemini"',
    gotoCalls: [],
    cookiesAccessed: false,
  };

  const page = {
    url() {
      return state.url;
    },
    setUrl(nextUrl) {
      state.url = nextUrl;
    },
    setBodyText(nextText) {
      state.bodyText = nextText;
    },
    setElements(nextElements) {
      state.elements = nextElements;
    },
    getGotoCalls() {
      return state.gotoCalls;
    },
    async goto(targetUrl) {
      state.gotoCalls.push(targetUrl);
      state.url = targetUrl;
      await initial.onGoto?.(targetUrl, state);
    },
    getByRole(role, opts = {}) {
      return makeLocator(() => matchRole(state.elements, role, opts));
    },
    getByLabel(text, opts = {}) {
      return makeLocator(() =>
        state.elements.filter(
          (el) => el.visible !== false && matchName(el.ariaLabel ?? el.name ?? '', text, opts.exact),
        ),
      );
    },
    getByPlaceholder(text, opts = {}) {
      return makeLocator(() =>
        state.elements.filter(
          (el) => el.visible !== false && matchName(el.placeholder ?? '', text, opts.exact),
        ),
      );
    },
    getByText(text, opts = {}) {
      return makeLocator(() =>
        state.elements.filter(
          (el) => el.visible !== false && matchName(el.text ?? el.name ?? '', text, opts.exact),
        ),
      );
    },
    locator(selector) {
      if (selector === 'body') {
        return makeLocator(() => [
          {
            tag: 'body',
            visible: true,
            text: state.bodyText,
            ariaSnapshotText: state.ariaSnapshotText,
            children: state.elements,
          },
        ]);
      }
      return makeLocator(() => matchSelector(state.elements, selector));
    },
    async ariaSnapshot() {
      return state.ariaSnapshotText;
    },
    async screenshot({ path: outPath }) {
      fs.writeFileSync(outPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    },
    waitForEvent(eventName, opts = {}) {
      const timeoutMs = opts.timeout ?? 5000;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          emitter.off(eventName, onEvent);
          reject(new Error(`Timeout waiting for ${eventName}`));
        }, timeoutMs);
        function onEvent(payload) {
          clearTimeout(timer);
          resolve(payload);
        }
        emitter.once(eventName, onEvent);
      });
    },
    emitDownload(downloadObj) {
      emitter.emit('download', downloadObj);
    },
    context() {
      return {
        cookies() {
          state.cookiesAccessed = true;
          throw new Error('Forbidden cookie access');
        },
        storageState() {
          state.cookiesAccessed = true;
          throw new Error('Forbidden storageState access');
        },
      };
    },
    _state: state,
  };
  return page;
}

test('chrome-launcher: findChromeExecutable respects GEMINI_CHROME_PATH override and OS fallbacks', () => {
  const overridePath = '/custom/bin/Google Chrome';
  assert.equal(
    findChromeExecutable(
      { GEMINI_CHROME_PATH: overridePath },
      { existsSync: (p) => p === overridePath, platform: 'darwin' },
    ),
    overridePath,
  );
  assert.equal(
    findChromeExecutable(
      { GEMINI_CHROME_PATH: '/nonexistent/chrome' },
      {
        existsSync: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        platform: 'darwin',
      },
    ),
    null,
  );
  assert.equal(
    findChromeExecutable(
      { GEMINI_CHROME_PATH: '   ' },
      {
        existsSync: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        platform: 'darwin',
      },
    ),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(
    findChromeExecutable(
      {},
      {
        existsSync: (p) => p === '/usr/bin/google-chrome',
        platform: 'linux',
      },
    ),
    '/usr/bin/google-chrome',
  );
  assert.equal(
    findChromeExecutable({}, { existsSync: () => false, platform: 'darwin' }),
    null,
  );
});

test('chrome-launcher: isProfileInUse detects a live SingletonLock owner and ignores stale or missing locks', async () => {
  assert.equal(parseSingletonLockPid('MacBook-Pro-12345'), 12345);
  assert.equal(parseSingletonLockPid('MacBook-Pro-abc'), null);
  assert.equal(parseSingletonLockPid(null), null);

  const live = await isProfileInUse('/tmp/profile', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {},
    getCommandLine: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/profile',
  });
  assert.deepEqual(live, { inUse: true, pid: 4242 });

  const reusedPid = await isProfileInUse('/tmp/profile', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {},
    getCommandLine: async () => '/usr/bin/some-unrelated-process --flag',
  });
  assert.deepEqual(reusedPid, { inUse: false, pid: null });

  const unreadableCommandLine = await isProfileInUse('/tmp/profile', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {},
    getCommandLine: async () => {
      throw new Error('ps unavailable');
    },
  });
  assert.deepEqual(unreadableCommandLine, { inUse: true, pid: 4242 });

  const spacedProfile = await isProfileInUse('/tmp/work 2', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {},
    getCommandLine: async () => 'chrome --user-data-dir=/tmp/work 2 --remote-debugging-port=9333',
  });
  assert.deepEqual(spacedProfile, { inUse: true, pid: 4242 });

  // The shorter `/tmp/work` must not match a Chrome using `/tmp/work 2`.
  const spacedProfileMismatch = await isProfileInUse('/tmp/work', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {},
    getCommandLine: async () => 'chrome --user-data-dir=/tmp/work 2 --remote-debugging-port=9333',
  });
  assert.deepEqual(spacedProfileMismatch, { inUse: false, pid: null });

  const stale = await isProfileInUse('/tmp/profile', {
    readlink: async () => 'MacBook-Pro-4242',
    kill: () => {
      const err = new Error('no such process');
      err.code = 'ESRCH';
      throw err;
    },
    getCommandLine: async () => {
      throw new Error('should not be called');
    },
  });
  assert.deepEqual(stale, { inUse: false, pid: null });

  const missing = await isProfileInUse('/tmp/profile', {
    readlink: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.deepEqual(missing, { inUse: false, pid: null });

  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile/', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile2', '/tmp/profile'),
    false,
  );
  // The flag value must match in full: a nested dir, a backup copy, a sibling name, or an unrelated
  // flag that merely contains the path must never count as this account's Chrome.
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile/nested', '/tmp/profile'),
    false,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/backup/tmp/profile', '/tmp/profile'),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/tmp/personal --disk-cache-dir=/tmp/profile',
      '/tmp/profile',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile-2', '/tmp/profile'),
    false,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --no-first-run --user-data-dir=/tmp/profile', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile/ --no-first-run', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir /tmp/profile', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome "--user-data-dir=C:\\Users\\Jane Doe\\.gemini-web-media\\profiles\\work" --no-first-run',
      'C:\\Users\\Jane Doe\\.gemini-web-media\\profiles\\work',
      'win32',
    ),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --no-first-run --user-data-dir=/tmp/工作', '/tmp/工作'),
    true,
  );
  // ps joins arguments with spaces and does not quote them, so the raw string must be compared
  // literally; tokenizing would truncate these paths.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/My Data/personal --remote-debugging-port=9333',
      '/x/My Data/personal',
    ),
    true,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/My Data/personal',
      '/x/My Data/personal',
    ),
    true,
  );
  // ...but a shorter path must not match a longer one that merely starts with it.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/My Data/personal-2 --remote-debugging-port=9333',
      '/x/My Data/personal',
    ),
    false,
  );
  // Value-quoted form used by hand-written shortcuts.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir="/tmp/my profile" --no-first-run',
      '/tmp/my profile',
    ),
    true,
  );
  // `ps` and PowerShell end their output with a newline; a flag in last position must still match.
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile\n', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile\r\n', '/tmp/profile'),
    true,
  );
  // Chrome's URL argument may follow the profile flag on a hand-started Chrome.
  assert.equal(
    commandLineReferencesProfile('chrome --user-data-dir=/tmp/profile about:blank', '/tmp/profile'),
    true,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/tmp/profile https://gemini.google.com/app',
      '/tmp/profile',
    ),
    true,
  );
  // Windows Explorer names a duplicated folder "<name> - Copy"; it is a different profile.
  assert.equal(
    commandLineReferencesProfile(
      'chrome.exe "--user-data-dir=C:\\g\\work - Copy" --remote-debugging-port=9333',
      'C:\\g\\work',
      'win32',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome.exe --user-data-dir=C:\\g\\work - Copy --remote-debugging-port=9333',
      'C:\\g\\work',
      'win32',
    ),
    false,
  );
  // A flag embedded in another argument is not a profile flag, and the last real flag wins.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/p/personal --disk-cache-dir=/x/--user-data-dir=/p/work',
      '/p/work',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/p/work --user-data-dir=/p/personal',
      '/p/work',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/p/work --user-data-dir=/p/personal',
      '/p/personal',
    ),
    true,
  );
  // A whole-argument-quoted path containing " -x" is a different profile, not a flag.
  assert.equal(
    commandLineReferencesProfile(
      'chrome.exe "--user-data-dir=C:\\g\\work -old" --remote-debugging-port=9333',
      'C:\\g\\work',
      'win32',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome.exe "--user-data-dir=C:\\g\\work -old" --remote-debugging-port=9333',
      'C:\\g\\work -old',
      'win32',
    ),
    true,
  );
  // `ps` cannot tell where a spaced path ends; the lock already proved ownership on POSIX.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/Data -Work/personal --remote-debugging-port=9333',
      '/x/Data -Work/personal',
    ),
    true,
  );
  // A spaced sibling is still a different profile, even when the path has a space in a parent dir.
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/My Data/work copy --remote-debugging-port=9333',
      '/x/My Data/work',
    ),
    false,
  );
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/x/My Data/work - Copy --remote-debugging-port=9333',
      '/x/My Data/work',
    ),
    false,
  );
  // A single-dash token after a spaced path is a path continuation on POSIX (`work -old`).
  assert.equal(
    commandLineReferencesProfile(
      'chrome --user-data-dir=/p/work -old --remote-debugging-port=9333',
      '/p/work',
    ),
    false,
  );
  // A quoted argument may follow an unquoted value.
  assert.equal(
    commandLineReferencesProfile(
      'chrome.exe --remote-debugging-port=9333 --user-data-dir=C:\\g\\work "https://gemini.google.com/app"',
      'C:\\g\\work',
      'win32',
    ),
    true,
  );
});

test('chrome-launcher: readProcessCommandLine forces a UTF-8 locale so ps cannot escape non-ASCII paths', async () => {
  const calls = [];
  const execFile = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return { stdout: 'chrome --user-data-dir=/tmp/工作\n' };
  };

  await readProcessCommandLine(4242, { execFile, env: {} });
  const call = calls.at(-1);
  assert.equal(call.command, 'ps');
  assert.match(call.opts.env.LC_ALL, /utf-?8/i);

  const utf8Env = { LANG: 'zh_CN.UTF-8' };
  await readProcessCommandLine(4242, { execFile, env: utf8Env });
  assert.match(calls.at(-1).opts.env.LC_ALL, /utf-?8/i);

  // "UTF-8" and "en_CN.UTF-8" are not valid macOS locale names, so macOS uses a known good one.
  const invalidLocaleEnv = { LC_CTYPE: 'UTF-8', LANG: 'C' };
  await readProcessCommandLine(4242, { execFile, env: invalidLocaleEnv });
  if (process.platform === 'darwin') {
    assert.equal(calls.at(-1).opts.env.LC_ALL, 'en_US.UTF-8');
  } else {
    assert.match(calls.at(-1).opts.env.LC_ALL, /utf-?8/i);
  }

  const nonUtf8Env = { LANG: 'C' };
  await readProcessCommandLine(4242, { execFile, env: nonUtf8Env });
  assert.match(calls.at(-1).opts.env.LC_ALL, /utf-?8/i);
});

test('chrome-launcher: isPlaywrightAvailable detects playwright chromium launcher', async () => {
  assert.equal(
    await isPlaywrightAvailable({
      importPlaywright: async () => ({
        chromium: { launchPersistentContext: async () => ({}) },
      }),
    }),
    true,
  );
  assert.equal(
    await isPlaywrightAvailable({
      importPlaywright: async () => {
        throw new Error('Cannot find package playwright');
      },
    }),
    false,
  );
});

test('chrome-launcher: spawnNativeChromeForLogin spawns stock Chrome with zero automation/CDP flags and handles timeout', async () => {
  const calls = [];
  const messages = [];
  const spawnOk = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    const child = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };

  const res = await spawnNativeChromeForLogin({
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    profileDir: '/tmp/gwm-profile-work',
    spawnFn: spawnOk,
    onMessage: (m) => messages.push(m),
  });

  assert.deepEqual(res, { exitCode: 0, timedOut: false });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    '--user-data-dir=/tmp/gwm-profile-work',
    '--no-first-run',
    '--no-default-browser-check',
    'https://gemini.google.com/app',
  ]);
  for (const arg of calls[0].args) {
    assert.equal(arg.includes('--enable-automation'), false);
    assert.equal(arg.includes('--remote-debugging-port'), false);
  }
  assert.ok(messages.length >= 1);

  const killedSignals = [];
  const spawnHang = () => {
    const child = new EventEmitter();
    child.kill = (sig) => {
      killedSignals.push(sig);
      child.emit('close', null);
      return true;
    };
    return child;
  };
  const timeoutRes = await spawnNativeChromeForLogin({
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    profileDir: '/tmp/gwm-profile-timeout',
    timeoutMs: 25,
    spawnFn: spawnHang,
  });
  assert.deepEqual(timeoutRes, { exitCode: null, timedOut: true });
  assert.ok(killedSignals.length >= 1);
});

test('chrome-launcher: launchPlaywrightContext launches persistent Chrome context keeping real Keychain', async () => {
  const launchCalls = [];
  const fakeContext = { close: async () => {} };
  const fakePw = {
    chromium: {
      async launchPersistentContext(userDataDir, options) {
        launchCalls.push({ userDataDir, options });
        return fakeContext;
      },
    },
  };

  const ctxHeadless = await launchPlaywrightContext({
    profileDir: '/tmp/profile-default',
    playwrightMod: fakePw,
  });
  assert.equal(ctxHeadless, fakeContext);
  assert.deepEqual(launchCalls[0], {
    userDataDir: '/tmp/profile-default',
    options: {
      channel: 'chrome',
      headless: true,
      acceptDownloads: true,
      ignoreDefaultArgs: ['--use-mock-keychain'],
    },
  });

  await launchPlaywrightContext({
    profileDir: '/tmp/profile-headed',
    headed: true,
    playwrightMod: fakePw,
  });
  assert.equal(launchCalls[1].options.headless, false);
  assert.deepEqual(launchCalls[1].options.ignoreDefaultArgs, ['--use-mock-keychain']);
});

test('pure classifiers: classifyPageState, classifyResponseOutcome, parseAccountHint, isChatClean', () => {
  assert.equal(
    classifyPageState({
      url: 'https://gemini.google.com/app',
      bodyText: 'Ask Gemini',
      hasSignInButton: false,
      hasComposer: true,
    }),
    'ready',
  );
  assert.equal(
    classifyPageState({
      url: 'https://accounts.google.com/v3/signin/identifier',
      bodyText: 'Sign in',
      hasSignInButton: true,
      hasComposer: false,
    }),
    'auth_required',
  );
  assert.equal(
    classifyPageState({
      url: 'https://gemini.google.com/app',
      bodyText: 'Sign in to continue',
      hasSignInButton: true,
      hasComposer: true,
    }),
    'auth_required',
  );
  assert.equal(
    classifyPageState({
      url: 'https://accounts.google.com/signin/v2/challenge/totp',
      bodyText: '2-Step Verification — verify you are human',
      hasSignInButton: false,
      hasComposer: false,
    }),
    'challenge_required',
  );
  assert.equal(
    classifyPageState({
      url: 'https://gemini.google.com/app',
      bodyText: '请完成人机身份验证以继续',
      hasSignInButton: false,
      hasComposer: false,
    }),
    'challenge_required',
  );

  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: true,
      replyText: '',
    }),
    'generating',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: true,
      hasDownloadButton: true,
      isGenerating: false,
      replyText: 'Here is your generated image.',
    }),
    'ready',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: true,
      isGenerating: false,
      replyText: 'No media rendered.',
    }),
    'text_only',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: 'Here is a text description of a cat instead.',
    }),
    'text_only',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: "I can't generate that image because it violates our safety policy. Please try again later.",
    }),
    'policy_refused',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: '我无法生成该内容，违反内容政策，请稍后再试。',
    }),
    'policy_refused',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: '您已达到生成次数上限，请稍后再试。',
    }),
    'quota_exceeded',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: 'Daily limit reached',
    }),
    'quota_exceeded',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      replyText: '您已达到配额上限',
    }),
    'quota_exceeded',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText: 'Something went wrong. Please try again later.',
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText: '发生错误，请稍后再试。',
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText: "I can't generate or play audio files directly here, but I can give you a blueprint.",
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText:
        'Because no image generation or retrieval tools are available in this turn, I cannot directly generate or display an image.',
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText:
        "I don't have an image generation tool active right now, so I can't generate the picture directly here.",
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText: 'Because direct image generation is unavailable right now, here are two image prompts.',
    }),
    'transient_error',
  );
  assert.equal(
    classifyResponseOutcome({
      hasMedia: false,
      hasDownloadButton: false,
      isGenerating: false,
      isComplete: true,
      replyText: 'I can’t generate the image directly in this chat.',
    }),
    'transient_error',
  );

  assert.equal(parseAccountHint('Google Account: Alice (alice@example.com)'), 'alice@example.com');
  assert.equal(parseAccountHint('Google 账号：Alice (alice@example.com)'), 'alice@example.com');
  assert.equal(parseAccountHint('Google Account: Alice'), 'Alice');
  assert.equal(parseAccountHint('Google Account'), null);
  assert.equal(parseAccountHint(null), null);

  assert.equal(isChatClean({ url: 'https://gemini.google.com/app', turnCount: 0 }), true);
  assert.equal(isChatClean({ url: 'https://gemini.google.com/u/1/app/', turnCount: 0 }), true);
  assert.equal(isChatClean({ url: 'https://gemini.google.com/app/c12345', turnCount: 0 }), false);
  assert.equal(isChatClean({ url: 'https://gemini.google.com/app', turnCount: 1 }), false);
  assert.equal(isChatClean({ url: 'https://gemini.google.com/app', turnCount: -1 }), false);
});

test('gemini-ui: inspectAuthState and ensureNewChat check auth and reset dirty chats', async () => {
  const page = createFakePage({
    url: 'https://gemini.google.com/app/oldchat99',
    bodyText: 'Previous chat',
    elements: [
      { role: 'textbox', name: '问问 Gemini', ariaLabel: '问问 Gemini' },
      { role: 'button', name: 'Google 账号：Bob (bob@example.com)', ariaLabel: 'Google 账号：Bob (bob@example.com)' },
      { tag: 'model-response', text: 'Old reply' },
      {
        role: 'button',
        name: '发起新对话',
        onClick() {
          page.setUrl('https://gemini.google.com/app');
          page.setElements([
            { role: 'textbox', name: '问问 Gemini', ariaLabel: '问问 Gemini' },
            { role: 'button', name: 'Google 账号：Bob (bob@example.com)', ariaLabel: 'Google 账号：Bob (bob@example.com)' },
          ]);
        },
      },
    ],
  });

  const auth = await inspectAuthState(page);
  assert.deepEqual(auth, {
    state: 'ready',
    emailHint: 'bob@example.com',
    url: 'https://gemini.google.com/app/oldchat99',
  });

  await ensureNewChat(page);
  assert.equal(page.url(), 'https://gemini.google.com/app');
  assert.equal(page.getGotoCalls().length, 0);

  const stuckPage = createFakePage({
    url: 'https://gemini.google.com/app/stuck',
    elements: [
      { role: 'textbox', name: 'Ask Gemini' },
      { tag: 'user-query', text: 'old' },
    ],
    onGoto(_url, st) {
      st.elements = [{ role: 'textbox', name: 'Ask Gemini' }];
    },
  });
  await ensureNewChat(stuckPage);
  assert.deepEqual(stuckPage.getGotoCalls(), [GEMINI_URL]);
});

test('gemini-ui: selectCreationTool handles direct tool, More tools submenu, tool_unavailable, and ui_changed', async () => {
  const composerA = { role: 'textbox', name: '问问 Gemini', value: '' };
  const pageDirect = createFakePage({
    elements: [
      composerA,
      {
        role: 'button',
        name: '工具',
        onClick() {
          pageDirect.setElements([
            composerA,
            { role: 'button', name: '工具' },
            {
              role: 'menuitem',
              name: '制作图片',
              onClick() {
                pageDirect.setElements([
                  composerA,
                  { role: 'button', name: '工具' },
                  { role: 'button', name: '取消选择 制作图片', ariaLabel: '取消选择 制作图片' },
                ]);
              },
            },
          ]);
        },
      },
    ],
  });
  assert.deepEqual(await selectCreationTool(pageDirect, 'image'), { ok: true });

  const composerB = { role: 'textbox', name: '问问 Gemini', value: '' };
  const pageMoreTools = createFakePage({
    elements: [
      composerB,
      {
        role: 'button',
        name: '+',
        onClick() {
          pageMoreTools.setElements([
            composerB,
            { role: 'button', name: '+' },
            { role: 'menuitem', name: '制作图片' },
            {
              role: 'menuitem',
              name: '更多工具',
              onClick() {
                pageMoreTools.setElements([
                  composerB,
                  { role: 'button', name: '+' },
                  {
                    role: 'menuitem',
                    name: '制作音乐',
                    onClick() {
                      pageMoreTools.setElements([
                        composerB,
                        { role: 'button', name: '+' },
                        { role: 'button', name: '制作音乐' },
                      ]);
                    },
                  },
                ]);
              },
            },
          ]);
        },
      },
    ],
  });
  assert.deepEqual(await selectCreationTool(pageMoreTools, 'music'), { ok: true });

  const composerMissing = { role: 'textbox', name: '问问 Gemini', value: '' };
  const pageUnavailable = createFakePage({
    elements: [
      composerMissing,
      {
        role: 'button',
        name: 'Tools',
        onClick() {
          pageUnavailable.setElements([
            composerMissing,
            { role: 'button', name: 'Tools' },
            { role: 'menuitem', name: 'Create image' },
            { role: 'menuitem', name: 'Create video', disabled: true },
          ]);
        },
      },
    ],
  });
  const unavailableDisabled = await selectCreationTool(pageUnavailable, 'video');
  assert.equal(unavailableDisabled.ok, false);
  assert.equal(unavailableDisabled.status, 'tool_unavailable');
  assert.equal(composerMissing.filledCalls ?? 0, 0);
  assert.equal(composerMissing.value, '');

  const unavailableMissing = await selectCreationTool(pageUnavailable, 'music');
  assert.equal(unavailableMissing.ok, false);
  assert.equal(unavailableMissing.status, 'tool_unavailable');
  assert.equal(composerMissing.filledCalls ?? 0, 0);

  const composerUiChanged = { role: 'textbox', name: 'Ask Gemini', value: '' };
  const pageNoChip = createFakePage({
    elements: [
      composerUiChanged,
      {
        role: 'button',
        name: 'Add tools',
        onClick() {
          pageNoChip.setElements([
            composerUiChanged,
            { role: 'button', name: 'Add tools' },
            {
              role: 'menuitem',
              name: 'Create video',
              onClick() {
                pageNoChip.setElements([composerUiChanged, { role: 'button', name: 'Add tools' }]);
              },
            },
          ]);
        },
      },
    ],
  });
  const uiChangedRes = await selectCreationTool(pageNoChip, 'video', { settleMs: 0 });
  assert.equal(uiChangedRes.ok, false);
  assert.equal(uiChangedRes.status, 'ui_changed');
  assert.equal(composerUiChanged.filledCalls ?? 0, 0);
});

test('gemini-ui: submitVerbatimPrompt inserts multi-line prompt untouched and clicks Send', async () => {
  const prompt = '  --ar 16:9\n"neon rain" in Tokyo 🌧️\nline 3  ';
  let sendClicks = 0;
  const composer = { role: 'textbox', name: '问问 Gemini', value: '', isContentEditable: true };
  const page = createFakePage({
    elements: [
      composer,
      {
        role: 'button',
        name: '发送',
        onClick() {
          sendClicks += 1;
        },
      },
    ],
  });

  await submitVerbatimPrompt(page, prompt);
  assert.equal(composer.value, prompt);
  assert.equal(sendClicks, 1);
});

test('gemini-ui: waitForGenerationResult handles ready, text_only, quota_exceeded, policy_refused, and timeout with chatUrl', async () => {
  const readyPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-ready',
    elements: [
      {
        tag: 'model-response',
        text: 'Generated image',
        children: [
          { tag: 'img', visible: true },
          { role: 'button', name: '下载完整尺寸', visible: true },
        ],
      },
    ],
  });
  const readyRes = await waitForGenerationResult(readyPage, { target: 'image', timeoutMs: 200, pollMs: 10 });
  assert.deepEqual(readyRes, {
    status: 'ready',
    replyText: 'Generated image',
    chatUrl: 'https://gemini.google.com/app/chat-ready',
  });

  const textOnlyPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-text',
    elements: [{ tag: 'model-response', text: 'Sorry, here is a story instead.', children: [{ tag: 'message-actions' }] }],
  });
  const textOnlyRes = await waitForGenerationResult(textOnlyPage, {
    target: 'image',
    timeoutMs: 200,
    pollMs: 10,
    textOnlyGraceMs: 0,
  });
  assert.equal(textOnlyRes.status, 'error');
  assert.equal(textOnlyRes.chatUrl, 'https://gemini.google.com/app/chat-text');

  const quotaPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-quota',
    elements: [{ tag: 'model-response', text: 'You have reached your daily limit. Please try again later.' }],
  });
  const quotaRes = await waitForGenerationResult(quotaPage, { target: 'video', timeoutMs: 200, pollMs: 10 });
  assert.equal(quotaRes.status, 'quota_exceeded');

  const transientErrorPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-transient',
    elements: [{ tag: 'model-response', text: 'Something went wrong. Please try again later.', children: [{ tag: 'message-actions' }] }],
  });
  const transientErrorRes = await waitForGenerationResult(transientErrorPage, {
    target: 'image',
    timeoutMs: 200,
    pollMs: 10,
  });
  assert.equal(transientErrorRes.status, 'error');
  assert.notEqual(transientErrorRes.status, 'quota_exceeded');

  const refusalPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-refused',
    elements: [
      {
        tag: 'model-response',
        text: "I can't generate that because it violates safety policy. Please try again later.",
      },
    ],
  });
  const refusalRes = await waitForGenerationResult(refusalPage, { target: 'image', timeoutMs: 200, pollMs: 10 });
  assert.equal(refusalRes.status, 'policy_refused');

  const timeoutPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-pending-999',
    elements: [
      { role: 'button', name: '停止生成' },
      { tag: 'model-response', text: '' },
    ],
  });
  const timeoutRes = await waitForGenerationResult(timeoutPage, { target: 'music', timeoutMs: 40, pollMs: 10 });
  assert.equal(timeoutRes.status, 'timeout');
  assert.equal(timeoutRes.chatUrl, 'https://gemini.google.com/app/chat-pending-999');
});

test('gemini-ui: waitForGenerationResult fails fast when the error turn is complete but the Stop button lingers', async () => {
  const page = createFakePage({
    url: 'https://gemini.google.com/app/chat-error-lingering-stop',
    elements: [
      { role: 'button', name: '停止回答' },
      {
        tag: 'model-response',
        text: 'Gemini 说\nSomething went wrong. Please try again later.',
        children: [{ tag: 'message-actions' }],
      },
    ],
  });
  const res = await waitForGenerationResult(page, { target: 'video', timeoutMs: 500, pollMs: 10 });
  assert.equal(res.status, 'error');
  assert.match(res.replyText, /Something went wrong/);
  assert.equal(res.chatUrl, 'https://gemini.google.com/app/chat-error-lingering-stop');
});

test('gemini-ui: waitForGenerationResult reveals a lazily loaded image whose caption completed first', async () => {
  const image = { tag: 'img', alt: '，AI 生成', visible: false };
  const download = { role: 'button', name: '下载完整尺寸的图片', visible: false };
  let scrolled = false;
  const turn = {
    tag: 'model-response',
    text: 'Gemini 说\n这是一幅展现名将征战的画面。希望这幅图符合您的期待。',
    children: [image, download, { tag: 'message-actions' }],
    onScrollIntoView() {
      scrolled = true;
      image.visible = true;
      download.visible = true;
    },
  };
  const page = createFakePage({
    url: 'https://gemini.google.com/app/chat-lazy-image',
    elements: [turn],
  });

  const res = await waitForGenerationResult(page, {
    target: 'image',
    timeoutMs: 2000,
    pollMs: 10,
    textOnlyGraceMs: 0,
  });
  assert.equal(res.status, 'ready');
  assert.match(res.replyText, /希望这幅图符合您的期待/);
  assert.equal(res.chatUrl, 'https://gemini.google.com/app/chat-lazy-image');
  assert.equal(scrolled, true);
});

test('gemini-ui: waitForGenerationResult counts a media node even when Playwright reports it hidden', async () => {
  let scrolled = false;
  const turn = {
    tag: 'model-response',
    text: 'Gemini 说\n这是生成的图片。',
    children: [
      { tag: 'img', alt: '，AI 生成', visible: false },
      { role: 'button', name: '下载完整尺寸的图片' },
      { tag: 'message-actions' },
    ],
    onScrollIntoView() {
      scrolled = true;
    },
  };
  const page = createFakePage({
    url: 'https://gemini.google.com/app/chat-counted-image',
    elements: [turn],
  });

  const res = await waitForGenerationResult(page, {
    target: 'image',
    timeoutMs: 1000,
    pollMs: 10,
    textOnlyGraceMs: 0,
  });
  assert.equal(res.status, 'ready');
  // The count-based check resolves the turn without needing the scroll path.
  assert.equal(scrolled, false);
});

test('gemini-ui: waitForGenerationResult waits out the text-only grace period for late media', async () => {
  const image = { tag: 'img', alt: '，AI 生成', visible: false };
  const download = { role: 'button', name: '下载完整尺寸的图片', visible: false };
  const turn = {
    tag: 'model-response',
    text: 'Gemini 说\n图片正在渲染。',
    children: [{ tag: 'message-actions' }],
  };
  const page = createFakePage({
    url: 'https://gemini.google.com/app/chat-grace-image',
    elements: [turn],
  });
  const timer = setTimeout(() => {
    image.visible = true;
    download.visible = true;
    turn.children.push(image, download);
  }, 300);

  try {
    const res = await waitForGenerationResult(page, {
      target: 'image',
      timeoutMs: 3000,
      pollMs: 10,
      textOnlyGraceMs: 1500,
    });
    assert.equal(res.status, 'ready');
  } finally {
    clearTimeout(timer);
  }
});

test('gemini-ui: waitForGenerationResult timeout preserves the conversation URL while still generating', async () => {
  const page = createFakePage({
    url: 'https://gemini.google.com/app/chat-kept',
    elements: [{ role: 'button', name: '停止生成' }],
  });
  const res = await waitForGenerationResult(page, { target: 'music', timeoutMs: 100, pollMs: 10 });
  assert.equal(res.status, 'timeout');
  assert.equal(res.chatUrl, 'https://gemini.google.com/app/chat-kept');
});

test('gemini-ui: waitForGenerationResult fails fast when Gemini abandons the conversation and returns to /app', async () => {
  const page = createFakePage({ url: GEMINI_URL, elements: [] });
  setTimeout(() => {
    page.setUrl('https://gemini.google.com/app/chat-abandoned');
    page.setElements([{ tag: 'model-response', text: '', children: [] }]);
  }, 10);
  setTimeout(() => {
    page.setUrl(GEMINI_URL);
    page.setElements([{ role: 'textbox', name: '问问 Gemini', value: 'a paper boat' }]);
  }, 60);

  const started = Date.now();
  const res = await waitForGenerationResult(page, { target: 'video', timeoutMs: 5000, pollMs: 10 });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 'error');
  assert.equal(res.retryable, true);
  assert.match(res.error, /abandoned/i);
  assert.equal(res.chatUrl, 'https://gemini.google.com/app/chat-abandoned');
  assert.ok(elapsed < 2000, `expected fast failure, took ${elapsed}ms`);
});

test('gemini-ui: waitForGenerationResult fails fast when the prompt stays in the composer and no chat URL was ever seen', async () => {
  const page = createFakePage({
    url: GEMINI_URL,
    elements: [{ role: 'textbox', name: '问问 Gemini', text: 'a paper boat' }],
  });
  const started = Date.now();
  const res = await waitForGenerationResult(page, { target: 'video', timeoutMs: 60_000, pollMs: 200 });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 'error');
  assert.equal(res.retryable, true);
  assert.match(res.error, /still in the composer/i);
  assert.ok(elapsed < 15_000, `expected ~10s failure, took ${elapsed}ms`);
});

test('gemini-ui: downloadGeneratedMedia uses waitForEvent(download), suffixes multi-output, and rejects 0-byte files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-ui-dl-'));
  try {
    const outPrefix = path.join(tmp, 'out', 'art.png');
    const page = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            {
              role: 'button',
              name: '下载完整尺寸',
              onClick() {
                queueMicrotask(() => {
                  page.emitDownload({
                    suggestedFilename: () => 'first.png',
                    failure: async () => null,
                    async saveAs(dest) {
                      fs.writeFileSync(dest, 'image-bytes-1');
                    },
                  });
                });
              },
            },
            {
              role: 'button',
              name: '下载完整尺寸',
              onClick() {
                queueMicrotask(() => {
                  page.emitDownload({
                    suggestedFilename: () => 'second.png',
                    failure: async () => null,
                    async saveAs(dest) {
                      fs.writeFileSync(dest, 'image-bytes-22');
                    },
                  });
                });
              },
            },
          ],
        },
      ],
    });

    const files = await downloadGeneratedMedia(page, { target: 'image', output: outPrefix, timeoutMs: 1000 });
    assert.deepEqual(files, [
      {
        path: path.join(tmp, 'out', 'art-1.png'),
        filename: 'art-1.png',
        mimeType: 'image/png',
        sizeBytes: 13,
      },
      {
        path: path.join(tmp, 'out', 'art-2.png'),
        filename: 'art-2.png',
        mimeType: 'image/png',
        sizeBytes: 14,
      },
    ]);

    const zeroPage = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            {
              role: 'button',
              name: 'Download',
              onClick() {
                queueMicrotask(() => {
                  zeroPage.emitDownload({
                    suggestedFilename: () => 'empty.mp4',
                    failure: async () => null,
                    async saveAs(dest) {
                      fs.writeFileSync(dest, '');
                    },
                  });
                });
              },
            },
          ],
        },
      ],
    });
    await assert.rejects(
      () => downloadGeneratedMedia(zeroPage, { target: 'video', outputDir: tmp, timeoutMs: 1000 }),
      /empty|0 bytes/i,
    );

    const dupDir = path.join(tmp, 'dup-dir');
    const dupPage = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            {
              role: 'button',
              name: 'Download full size',
              onClick() {
                queueMicrotask(() => {
                  dupPage.emitDownload({
                    suggestedFilename: () => 'Gemini_Image.png',
                    failure: async () => null,
                    async saveAs(dest) {
                      fs.writeFileSync(dest, 'img-one');
                    },
                  });
                });
              },
            },
            {
              role: 'button',
              name: 'Download full size',
              onClick() {
                queueMicrotask(() => {
                  dupPage.emitDownload({
                    suggestedFilename: () => 'Gemini_Image.png',
                    failure: async () => null,
                    async saveAs(dest) {
                      fs.writeFileSync(dest, 'img-two');
                    },
                  });
                });
              },
            },
          ],
        },
      ],
    });
    const dupFiles = await downloadGeneratedMedia(dupPage, {
      target: 'image',
      outputDir: dupDir,
      timeoutMs: 1000,
    });
    assert.deepEqual(
      dupFiles.map((f) => f.filename),
      ['Gemini_Image-1.png', 'Gemini_Image-2.png'],
    );
    assert.equal(fs.readFileSync(dupFiles[0].path, 'utf8'), 'img-one');
    assert.equal(fs.readFileSync(dupFiles[1].path, 'utf8'), 'img-two');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gemini-ui: downloadGeneratedMedia chooses the audio-only format from the music download menu', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-ui-music-dl-'));
  try {
    let videoItemClicks = 0;
    const page = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            {
              role: 'button',
              name: '下载音乐作品',
              onClick() {
                page.setElements([
                  {
                    tag: 'model-response',
                    children: [
                      {
                        role: 'button',
                        name: '下载音乐作品',
                        onClick() {
                          throw new Error('download button clicked twice');
                        },
                      },
                      {
                        role: 'menu',
                        tag: 'div',
                        children: [
                          {
                            role: 'menuitem',
                            name: '视频 音频和封面图片',
                            onClick() {
                              videoItemClicks += 1;
                            },
                          },
                          {
                            role: 'menuitem',
                            name: '纯音频 MP3 音轨',
                            onClick() {
                              page.emitDownload({
                                suggestedFilename: () => 'October_Windowpane.mp3',
                                failure: async () => null,
                                async saveAs(dest) {
                                  fs.writeFileSync(dest, 'mp3-bytes');
                                },
                              });
                            },
                          },
                        ],
                      },
                    ],
                  },
                ]);
              },
            },
          ],
        },
      ],
    });

    const files = await downloadGeneratedMedia(page, {
      target: 'music',
      outputDir: path.join(tmp, 'out'),
      timeoutMs: 1000,
    });
    assert.equal(videoItemClicks, 0);
    assert.equal(files.length, 1);
    assert.equal(files[0].filename, 'October_Windowpane.mp3');
    assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'mp3-bytes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gemini-ui: ignores home suggestion buttons outside menu and resolves sibling media inside model-response', async () => {
  let suggestionClicked = false;
  const pageWithSuggestion = createFakePage({
    elements: [
      { role: 'textbox', name: 'Ask Gemini', value: '' },
      {
        role: 'button',
        name: 'Create image',
        onClick() {
          suggestionClicked = true;
        },
      },
      {
        role: 'button',
        name: 'Tools',
        onClick() {
          pageWithSuggestion.setElements([
            { role: 'textbox', name: 'Ask Gemini', value: '' },
            {
              role: 'button',
              name: 'Create image',
              onClick() {
                suggestionClicked = true;
              },
            },
            { role: 'button', name: 'Tools' },
            {
              role: 'menu',
              children: [{ role: 'menuitem', name: 'Deep Research' }],
            },
          ]);
        },
      },
    ],
  });

  const unavailable = await selectCreationTool(pageWithSuggestion, 'image');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 'tool_unavailable');
  assert.equal(suggestionClicked, false);

  const nestedResponsePage = createFakePage({
    url: 'https://gemini.google.com/app/nested-1',
    elements: [
      {
        tag: 'model-response',
        text: 'Done',
        children: [
          { tag: 'message-content', text: 'Done' },
          { tag: 'img', visible: true },
          { role: 'button', name: 'Download full size', visible: true },
        ],
      },
    ],
  });
  const nestedRes = await waitForGenerationResult(nestedResponsePage, {
    target: 'image',
    timeoutMs: 200,
    pollMs: 10,
  });
  assert.equal(nestedRes.status, 'ready');
});

test('gemini-ui: captureDiagnostics writes read-only ariaSnapshot and PNG screenshot without touching cookies', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-ui-diag-'));
  try {
    const page = createFakePage({
      ariaSnapshotText: '- main:\n  - button "Tools"',
    });
    const diag = await captureDiagnostics(page, tmp, 'ui-changed');
    assert.ok(diag.snapshotPath && fs.existsSync(diag.snapshotPath));
    assert.ok(diag.screenshotPath && fs.existsSync(diag.screenshotPath));
    assert.equal(fs.readFileSync(diag.snapshotPath, 'utf8'), '- main:\n  - button "Tools"');
    assert.equal(page._state.cookiesAccessed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gemini-ui: decorative avatar img or generic Play button in text-only model-response fails fast instead of timing out', async () => {
  const avatarTextPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-avatar-text',
    elements: [
      {
        tag: 'model-response',
        text: 'I can explain that instead.',
        children: [
          { tag: 'img', visible: true, attributes: { alt: 'Gemini avatar' } },
          { tag: 'message-content', text: 'I can explain that instead.' },
          { tag: 'message-actions' },
        ],
      },
    ],
  });
  const avatarRes = await waitForGenerationResult(avatarTextPage, {
    target: 'image',
    timeoutMs: 300,
    pollMs: 10,
    textOnlyGraceMs: 0,
  });
  assert.equal(avatarRes.status, 'error');
  assert.equal(avatarRes.chatUrl, 'https://gemini.google.com/app/chat-avatar-text');
  assert.match(avatarRes.error ?? '', /text-only/i);

  const genericPlayTextPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-play-text',
    elements: [
      {
        tag: 'model-response',
        text: 'Here are the lyrics you requested.',
        children: [
          { tag: 'message-actions' },
          {
            tag: 'button',
            role: 'button',
            name: 'Play',
            ariaLabel: 'Play',
            visible: true,
          },
        ],
      },
    ],
  });
  const playRes = await waitForGenerationResult(genericPlayTextPage, {
    target: 'music',
    timeoutMs: 300,
    pollMs: 10,
    textOnlyGraceMs: 0,
  });
  assert.equal(playRes.status, 'error');
  assert.equal(playRes.chatUrl, 'https://gemini.google.com/app/chat-play-text');

  const realMusicPage = createFakePage({
    url: 'https://gemini.google.com/app/chat-real-music',
    elements: [
      {
        tag: 'model-response',
        text: 'Generated music track.',
        children: [
          {
            tag: 'div',
            attributes: { 'data-test-id': 'music-player' },
            visible: true,
            children: [
              {
                tag: 'button',
                role: 'button',
                name: 'Play',
                ariaLabel: 'Play',
                visible: true,
              },
            ],
          },
          { role: 'button', name: 'Download', visible: true },
        ],
      },
    ],
  });
  const realMusicRes = await waitForGenerationResult(realMusicPage, {
    target: 'music',
    timeoutMs: 200,
    pollMs: 10,
  });
  assert.equal(realMusicRes.status, 'ready');
});

test('gemini-ui: inspectAuthState, ensureNewChat, selectCreationTool, and submitVerbatimPrompt honor explicit opts timing without waitForTimeout/waitForLoadState', async () => {
  // 1. inspectAuthState waits up to loadTimeoutMs for delayed hydration even when page omits waitForLoadState.
  const hydratingPage = createFakePage({
    url: 'https://gemini.google.com/app',
    bodyText: 'Loading...',
    elements: [],
  });
  setTimeout(() => {
    hydratingPage.setBodyText('Ask Gemini');
    hydratingPage.setElements([
      { role: 'textbox', name: 'Ask Gemini', ariaLabel: 'Ask Gemini' },
      { role: 'button', name: 'Google Account: Alice (alice@example.com)', ariaLabel: 'Google Account: Alice (alice@example.com)' },
    ]);
  }, 15);
  const authRes = await inspectAuthState(hydratingPage, { loadTimeoutMs: 150, pollMs: 5 });
  assert.deepEqual(authRes, {
    state: 'ready',
    emailHint: 'alice@example.com',
    url: 'https://gemini.google.com/app',
  });

  // 2. ensureNewChat polls settleMs after clicking New chat even when page omits waitForTimeout.
  const asyncNewChatPage = createFakePage({
    url: 'https://gemini.google.com/app/old-1',
    elements: [
      { role: 'textbox', name: 'Ask Gemini' },
      { tag: 'model-response', text: 'Old turn' },
      {
        role: 'button',
        name: 'New chat',
        onClick() {
          setTimeout(() => {
            asyncNewChatPage.setUrl('https://gemini.google.com/app');
            asyncNewChatPage.setElements([{ role: 'textbox', name: 'Ask Gemini' }]);
          }, 15);
        },
      },
    ],
  });
  await ensureNewChat(asyncNewChatPage, { settleMs: 150, loadTimeoutMs: 50, pollMs: 5 });
  assert.equal(asyncNewChatPage.url(), 'https://gemini.google.com/app');
  assert.equal(asyncNewChatPage.getGotoCalls().length, 0);

  // 3. ensureNewChat polls loadTimeoutMs after goto() even when page omits waitForLoadState.
  const asyncGotoPage = createFakePage({
    url: 'https://gemini.google.com/app/stuck-2',
    elements: [{ tag: 'user-query', text: 'old' }],
    onGoto(_url, st) {
      setTimeout(() => {
        st.elements = [{ role: 'textbox', name: 'Ask Gemini' }];
      }, 15);
    },
  });
  await ensureNewChat(asyncGotoPage, { settleMs: 20, loadTimeoutMs: 150, pollMs: 5 });
  assert.deepEqual(asyncGotoPage.getGotoCalls(), [GEMINI_URL]);

  // 4. selectCreationTool honors settleMs/pollMs when chip mounts asynchronously without page.waitForTimeout.
  const composerAsyncChip = { role: 'textbox', name: 'Ask Gemini', value: '' };
  const asyncChipPage = createFakePage({
    elements: [
      composerAsyncChip,
      {
        role: 'button',
        name: 'Tools',
        onClick() {
          asyncChipPage.setElements([
            composerAsyncChip,
            { role: 'button', name: 'Tools' },
            {
              role: 'menuitem',
              name: 'Create image',
              onClick() {
                setTimeout(() => {
                  asyncChipPage.setElements([
                    composerAsyncChip,
                    { role: 'button', name: 'Tools' },
                    { role: 'button', name: 'Deselect Create image', ariaLabel: 'Deselect Create image' },
                  ]);
                }, 15);
              },
            },
          ]);
        },
      },
    ],
  });
  assert.deepEqual(await selectCreationTool(asyncChipPage, 'image', { settleMs: 150, pollMs: 5 }), { ok: true });

  // 5. submitVerbatimPrompt honors settleMs/pollMs while Send enables asynchronously without page.waitForTimeout.
  let asyncSendClicks = 0;
  const sendBtn = {
    role: 'button',
    name: 'Send',
    disabled: true,
    onClick() {
      asyncSendClicks += 1;
    },
  };
  const asyncSendComposer = { role: 'textbox', name: 'Ask Gemini', value: '' };
  const asyncSendPage = createFakePage({
    elements: [asyncSendComposer, sendBtn],
  });
  setTimeout(() => {
    sendBtn.disabled = false;
  }, 15);
  await submitVerbatimPrompt(asyncSendPage, 'hello world', { settleMs: 150, pollMs: 5 });
  assert.equal(asyncSendClicks, 1);
});

test('gemini-ui: selectCreationTool polls async + and More tools menus, blocks page-wide button fallback, and scopes active tool chip checks', async () => {
  // 1. Delayed + menu mount and delayed More tools submenu mount both resolve via menu polling.
  const composerAsyncMenu = { role: 'textbox', name: 'Ask Gemini', value: '' };
  const asyncMenusPage = createFakePage({
    elements: [
      composerAsyncMenu,
      {
        role: 'button',
        name: '+',
        onClick() {
          setTimeout(() => {
            asyncMenusPage.setElements([
              composerAsyncMenu,
              { role: 'button', name: '+' },
              {
                role: 'menu',
                children: [
                  {
                    role: 'menuitem',
                    name: 'More tools',
                    onClick() {
                      setTimeout(() => {
                        asyncMenusPage.setElements([
                          composerAsyncMenu,
                          { role: 'button', name: '+' },
                          {
                            role: 'menu',
                            children: [
                              {
                                role: 'menuitem',
                                name: 'Create music',
                                onClick() {
                                  asyncMenusPage.setElements([
                                    composerAsyncMenu,
                                    { role: 'button', name: '+' },
                                    { role: 'button', name: 'Deselect Create music', ariaLabel: 'Deselect Create music' },
                                  ]);
                                },
                              },
                            ],
                          },
                        ]);
                      }, 15);
                    },
                  },
                ],
              },
            ]);
          }, 15);
        },
      },
    ],
  });
  assert.deepEqual(
    await selectCreationTool(asyncMenusPage, 'music', { menuTimeoutMs: 150, settleMs: 150, pollMs: 5 }),
    { ok: true },
  );

  // 2. When no MENU_CONTAINER_SELECTOR exists, findMenuAction must NOT fall back to page-wide suggestion buttons.
  let starterPillClicked = false;
  const noMenuContainerPage = createFakePage({
    elements: [
      { role: 'textbox', name: 'Ask Gemini', value: '' },
      {
        role: 'button',
        name: 'Create image',
        onClick() {
          starterPillClicked = true;
        },
      },
      {
        role: 'button',
        name: 'Tools',
        onClick() {
          // Tools click renders no menu container or menuitem; page-wide Create image pill must be ignored.
        },
      },
    ],
  });
  const noMenuRes = await selectCreationTool(noMenuContainerPage, 'image', {
    menuTimeoutMs: 20,
    settleMs: 20,
    pollMs: 5,
  });
  assert.equal(noMenuRes.ok, false);
  assert.equal(noMenuRes.status, 'tool_unavailable');
  assert.equal(starterPillClicked, false);

  // 3. When COMPOSER_CONTAINER_SELECTOR exists, findActiveToolChip must inspect ONLY inside composer container(s).
  const toolsBtnInComposer = {
    role: 'button',
    name: 'Tools',
    onClick() {
      scopedComposerPage.setElements([
        {
          tag: 'div',
          className: 'input-area',
          children: [
            { role: 'textbox', name: 'Ask Gemini', value: '' },
            { role: 'button', name: 'Tools' },
            {
              role: 'menu',
              children: [
                {
                  role: 'menuitem',
                  name: 'Create image',
                  onClick() {
                    // Chip intentionally omitted from composer; only external starter pill exists.
                    scopedComposerPage.setElements([
                      {
                        tag: 'div',
                        className: 'input-area',
                        children: [
                          { role: 'textbox', name: 'Ask Gemini', value: '' },
                          { role: 'button', name: 'Tools' },
                        ],
                      },
                      { role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } },
                    ]);
                  },
                },
              ],
            },
          ],
        },
        { role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } },
      ]);
    },
  };
  const scopedComposerPage = createFakePage({
    elements: [
      {
        tag: 'div',
        className: 'input-area',
        children: [{ role: 'textbox', name: 'Ask Gemini', value: '' }, toolsBtnInComposer],
      },
      { role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } },
    ],
  });
  const scopedFail = await selectCreationTool(scopedComposerPage, 'image', {
    menuTimeoutMs: 50,
    settleMs: 30,
    pollMs: 5,
  });
  assert.equal(scopedFail.ok, false);
  assert.equal(scopedFail.status, 'ui_changed');

  // 3b. When active chip mounts inside COMPOSER_CONTAINER_SELECTOR, selectCreationTool succeeds.
  const scopedPassPage = createFakePage({
    elements: [
      {
        tag: 'div',
        className: 'input-area',
        children: [
          { role: 'textbox', name: 'Ask Gemini', value: '' },
          {
            role: 'button',
            name: 'Tools',
            onClick() {
              scopedPassPage.setElements([
                {
                  tag: 'div',
                  className: 'input-area',
                  children: [
                    { role: 'textbox', name: 'Ask Gemini', value: '' },
                    { role: 'button', name: 'Tools' },
                    {
                      role: 'menu',
                      children: [
                        {
                          role: 'menuitem',
                          name: 'Create image',
                          onClick() {
                            scopedPassPage.setElements([
                              {
                                tag: 'div',
                                className: 'input-area',
                                children: [
                                  { role: 'textbox', name: 'Ask Gemini', value: '' },
                                  { role: 'button', name: 'Tools' },
                                  { role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } },
                                ],
                              },
                            ]);
                          },
                        },
                      ],
                    },
                  ],
                },
              ]);
            },
          },
        ],
      },
      { role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } },
    ],
  });
  assert.deepEqual(
    await selectCreationTool(scopedPassPage, 'image', { menuTimeoutMs: 50, settleMs: 30, pollMs: 5 }),
    { ok: true },
  );

  // 4. When no composer wrapper exists, findActiveToolChip excludes buttons inside suggestion containers.
  const suggestionOnlyPage = createFakePage({
    elements: [
      { role: 'textbox', name: 'Ask Gemini', value: '' },
      {
        tag: 'div',
        attributes: { 'data-test-id': 'suggestion-chips' },
        children: [{ role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } }],
      },
      {
        role: 'button',
        name: 'Tools',
        onClick() {
          suggestionOnlyPage.setElements([
            { role: 'textbox', name: 'Ask Gemini', value: '' },
            {
              tag: 'div',
              attributes: { 'data-test-id': 'suggestion-chips' },
              children: [{ role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } }],
            },
            { role: 'button', name: 'Tools' },
            {
              role: 'menu',
              children: [
                {
                  role: 'menuitem',
                  name: 'Create image',
                  onClick() {
                    suggestionOnlyPage.setElements([
                      { role: 'textbox', name: 'Ask Gemini', value: '' },
                      {
                        tag: 'div',
                        attributes: { 'data-test-id': 'suggestion-chips' },
                        children: [{ role: 'button', name: 'Create image', attributes: { 'aria-pressed': 'true' } }],
                      },
                      { role: 'button', name: 'Tools' },
                    ]);
                  },
                },
              ],
            },
          ]);
        },
      },
    ],
  });
  const suggestionFail = await selectCreationTool(suggestionOnlyPage, 'image', {
    menuTimeoutMs: 50,
    settleMs: 30,
    pollMs: 5,
  });
  assert.equal(suggestionFail.ok, false);
  assert.equal(suggestionFail.status, 'ui_changed');
});

test('gemini-ui: inspectAuthState does not report ready when the composer renders before the sign-in button', async () => {
  // Live signed-out Gemini renders a usable composer first and the 登录 button afterwards.
  const signedOutPage = createFakePage({
    url: GEMINI_URL,
    elements: [{ role: 'textbox', name: '问问 Gemini' }],
  });
  setTimeout(() => {
    signedOutPage.setElements([
      { role: 'textbox', name: '问问 Gemini' },
      { role: 'button', name: '登录' },
    ]);
  }, 30);
  const signedOut = await inspectAuthState(signedOutPage, { loadTimeoutMs: 300, pollMs: 5 });
  assert.equal(signedOut.state, 'auth_required');
  assert.equal(signedOut.emailHint, null);

  // A chat title containing 登录 must not hide a visible signed-in account.
  const signedInPage = createFakePage({
    url: GEMINI_URL,
    elements: [
      { role: 'textbox', name: '问问 Gemini' },
      { role: 'link', name: '登录页面设计' },
      { role: 'button', name: 'Google 账号：Bob (bob@example.com)', ariaLabel: 'Google 账号：Bob (bob@example.com)' },
    ],
  });
  const signedIn = await inspectAuthState(signedInPage, { loadTimeoutMs: 100, pollMs: 5 });
  assert.equal(signedIn.state, 'ready');
  assert.equal(signedIn.emailHint, 'bob@example.com');
});

test('gemini-ui: selectCreationTool reports auth_required when tools are disabled because the page is signed out', async () => {
  const base = [{ role: 'textbox', name: '问问 Gemini' }, { role: 'button', name: '登录' }];
  const page = createFakePage({
    url: GEMINI_URL,
    elements: [
      ...base,
      {
        role: 'button',
        name: '上传和工具',
        onClick() {
          page.setElements([...base, { role: 'menuitemcheckbox', name: '制作图片', disabled: true }]);
        },
      },
    ],
  });
  const res = await selectCreationTool(page, 'image', { settleMs: 50, pollMs: 5 });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'auth_required');
});

test('gemini-ui: waitForGenerationResult keeps waiting while the live turn only shows its screen-reader label or progress text', async () => {
  const page = createFakePage({
    url: 'https://gemini.google.com/app/live1',
    elements: [{ tag: 'model-response', text: 'Gemini 说' }],
  });
  setTimeout(() => {
    page.setElements([{ tag: 'model-response', text: 'Gemini 说\n正在制作图片…' }]);
  }, 40);
  setTimeout(() => {
    page.setElements([
      {
        tag: 'model-response',
        text: 'Gemini 说',
        children: [
          { tag: 'generated-image', children: [{ tag: 'img', alt: 'A cat' }] },
          { role: 'button', name: '下载完整尺寸的图片' },
          { tag: 'message-actions' },
        ],
      },
    ]);
  }, 90);
  const res = await waitForGenerationResult(page, { target: 'image', timeoutMs: 1000, pollMs: 5 });
  assert.equal(res.status, 'ready');
  assert.equal(res.replyText, '');

  const textPage = createFakePage({
    url: 'https://gemini.google.com/app/live2',
    elements: [{ tag: 'model-response', text: 'Gemini said\nHere is an idea', children: [{ tag: 'message-actions' }] }],
  });
  const textRes = await waitForGenerationResult(textPage, { target: 'image', timeoutMs: 200, pollMs: 5 });
  assert.equal(textRes.status, 'error');
  assert.equal(textRes.replyText, 'Here is an idea');
});

test('gemini-ui: selectCreationTool opens a More tools submenu that expands on hover and toggles shut on click', async () => {
  const composer = { role: 'textbox', name: '问问 Gemini', value: '' };
  const plus = { role: 'button', name: '上传和工具' };
  let expanded = false;
  const more = {
    role: 'menuitem',
    name: '更多工具',
    attributes: { 'aria-expanded': 'false' },
    onHover: () => render(true),
    onClick: () => render(!expanded),
  };
  const video = {
    role: 'menuitemcheckbox',
    name: '制作视频',
    onClick() {
      page.setElements([composer, plus, { role: 'button', name: '取消选择“制作视频”' }]);
    },
  };
  const page = createFakePage({ url: GEMINI_URL, elements: [composer, plus] });
  function render(next) {
    expanded = next;
    more.attributes['aria-expanded'] = String(next);
    page.setElements([composer, plus, more, ...(next ? [video] : [])]);
  }
  plus.onClick = () => render(false);

  assert.deepEqual(await selectCreationTool(page, 'video', { settleMs: 60, pollMs: 5 }), { ok: true });
});

test('gemini-ui: selectCreationTool prefers the composer "上传和工具" button over sidebar items containing 工具', async () => {
  const composer = { role: 'textbox', name: '问问 Gemini', value: '' };
  const sidebarMore = {
    role: 'button',
    name: '“Gemini 媒体生成控制工具方案”的更多选项',
    onClick() {
      throw new Error('sidebar conversation options must not be clicked');
    },
  };
  const plus = { role: 'button', name: '上传和工具' };
  const page = createFakePage({ url: GEMINI_URL, elements: [sidebarMore, composer, plus] });
  plus.onClick = () => {
    page.setElements([
      sidebarMore,
      composer,
      plus,
      {
        role: 'menuitem',
        name: '制作视频',
        onClick() {
          page.setElements([sidebarMore, composer, plus, { role: 'button', name: '取消选择“制作视频”' }]);
        },
      },
    ]);
  };

  assert.deepEqual(await selectCreationTool(page, 'video', { settleMs: 60, pollMs: 5 }), { ok: true });
});

test('gemini-ui: selectCreationTool dismisses the first-use creation tool promo dialog that blocks the composer', async () => {
  const composer = { role: 'textbox', name: '问问 Gemini', value: '' };
  const plus = { role: 'button', name: '上传和工具' };
  const chip = { role: 'button', name: '取消选择“制作视频”' };
  let ctaClicks = 0;
  const page = createFakePage({ url: GEMINI_URL, elements: [composer, plus] });
  plus.onClick = () => {
    page.setElements([
      composer,
      plus,
      {
        role: 'menuitem',
        name: '制作视频',
        onClick() {
          page.setElements([
            composer,
            plus,
            chip,
            {
              role: 'dialog',
              tag: 'mat-dialog-container',
              text: '创作视频\nGemini Omni 加持\n立即体验',
              children: [
                {
                  role: 'button',
                  name: '立即体验',
                  onClick() {
                    ctaClicks += 1;
                    page.setElements([composer, plus, chip]);
                  },
                },
              ],
            },
          ]);
        },
      },
    ]);
  };

  assert.deepEqual(await selectCreationTool(page, 'video', { settleMs: 60, pollMs: 5 }), { ok: true });
  assert.equal(ctaClicks, 1);
});

test('gemini-ui: selectCreationTool clears a restored prompt draft and stale tool chip before choosing the target', async () => {
  const composer = {
    role: 'textbox',
    name: '问问 Gemini',
    value: '',
    text: 'old draft prompt',
    isContentEditable: true,
  };
  const oldChip = {
    role: 'button',
    name: '取消选择“视频”',
    onClick() {
      page.setElements([composer, plus]);
    },
  };
  const plus = {
    role: 'button',
    name: '上传和工具',
    onClick() {
      page.setElements([
        composer,
        plus,
        {
          role: 'menuitem',
          name: '制作图片',
          onClick() {
            page.setElements([composer, plus, { role: 'button', name: '取消选择“制作图片”' }]);
          },
        },
      ]);
    },
  };
  const page = createFakePage({ url: GEMINI_URL, elements: [composer, oldChip, plus] });

  assert.deepEqual(await selectCreationTool(page, 'image', { settleMs: 60, pollMs: 5 }), { ok: true });
  assert.equal(composer.filledCalls, 1);
  assert.equal(composer.value, '');
});

test('gemini-ui: submitVerbatimPrompt clears a late promo dialog and retries Send once', async () => {
  const composer = { role: 'textbox', name: '问问 Gemini', value: '' };
  let sendClicks = 0;
  let ctaClicks = 0;
  const send = {
    role: 'button',
    name: '发送',
    onClick() {
      sendClicks += 1;
      if (sendClicks === 1) {
        throw new Error('cdk-overlay-backdrop intercepts pointer events');
      }
    },
  };
  const dialog = {
    role: 'dialog',
    text: '创作视频',
    children: [
      {
        role: 'button',
        name: '立即体验',
        onClick() {
          ctaClicks += 1;
          page.setElements([composer, send]);
        },
      },
    ],
  };
  const page = createFakePage({ url: GEMINI_URL, elements: [composer, send, dialog] });

  await submitVerbatimPrompt(page, 'a cat', { settleMs: 50, pollMs: 5 });
  assert.equal(ctaClicks, 1);
  assert.equal(sendClicks, 2);
});

test('gemini-ui: downloadGeneratedMedia accepts an injected download strategy and shares click/menu/0-byte logic', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-ui-injected-dl-'));
  try {
    let formatClicks = 0;
    const page = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            {
              role: 'button',
              name: '下载音乐作品',
              onClick() {
                page.setElements([
                  {
                    tag: 'model-response',
                    children: [
                      { role: 'button', name: '下载音乐作品' },
                      {
                        role: 'menu',
                        tag: 'div',
                        children: [
                          {
                            role: 'menuitem',
                            name: 'MP3 音轨',
                            onClick() {
                              formatClicks += 1;
                            },
                          },
                        ],
                      },
                    ],
                  },
                ]);
              },
            },
          ],
        },
      ],
    });

    const files = await downloadGeneratedMedia(page, {
      target: 'music',
      outputDir: path.join(tmp, 'out'),
      timeoutMs: 1000,
      startDownload: async (_page, _button, ctx) => {
        assert.equal(typeof ctx.clickControl, 'function');
        await ctx.clickControl(() => false);
        return {
          suggestedFilename: 'custom-track.mp3',
          saveAs: async (dest) => fs.writeFileSync(dest, 'music-bytes'),
        };
      },
    });
    assert.equal(formatClicks, 1);
    assert.equal(files.length, 1);
    assert.equal(files[0].filename, 'custom-track.mp3');
    assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'music-bytes');

    const zeroPage = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [{ role: 'button', name: 'Download' }],
        },
      ],
    });
    const zeroDest = path.join(tmp, 'empty.png');
    await assert.rejects(
      () =>
        downloadGeneratedMedia(zeroPage, {
          target: 'image',
          outputDir: tmp,
          timeoutMs: 1000,
          startDownload: async (_page, _button, ctx) => {
            await ctx.clickControl(() => true);
            return {
              suggestedFilename: 'empty.png',
              saveAs: async (dest) => fs.writeFileSync(dest, ''),
            };
          },
        }),
      /empty|0 bytes/i,
    );
    assert.equal(fs.existsSync(zeroDest), false);

    // Destination naming stays shared: duplicate suggested names are de-duplicated.
    const dupPage = createFakePage({
      elements: [
        {
          tag: 'model-response',
          children: [
            { role: 'button', name: 'Download full size' },
            { role: 'button', name: 'Download full size' },
          ],
        },
      ],
    });
    const dupDir = path.join(tmp, 'dup');
    const dupFiles = await downloadGeneratedMedia(dupPage, {
      target: 'image',
      outputDir: dupDir,
      timeoutMs: 1000,
      startDownload: async (_page, _button, ctx) => {
        await ctx.clickControl(() => true);
        return {
          suggestedFilename: 'Gemini_Image.png',
          saveAs: async (dest) => fs.writeFileSync(dest, 'img'),
        };
      },
    });
    assert.deepEqual(
      dupFiles.map((file) => file.filename),
      ['Gemini_Image-1.png', 'Gemini_Image-2.png'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
