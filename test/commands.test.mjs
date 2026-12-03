import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GEMINI_URL } from '../scripts/lib/constants.mjs';
import {
  acquireAccountLock,
  getProfileDir,
  loadConfig,
  upsertAccount,
} from '../scripts/lib/state-store.mjs';
import {
  runAuthList,
  runAuthLogin,
  runAuthRemove,
  runAuthStatus,
  runAuthUse,
  runDownloadsCollect,
  runDownloadsSnapshot,
  runGenerate,
} from '../scripts/lib/commands.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'gemini-web-media.mjs');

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
  let closeCalls = 0;
  const context = {
    pages: () => [page],
    newPage: async () => page,
    close: async () => {
      closeCalls += 1;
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
    inspectAuthState: async () => {
      events.push('inspectAuthState');
      return { state: 'ready', emailHint: 'user@example.com', url: GEMINI_URL };
    },
    ensureNewChat: async () => {
      events.push('ensureNewChat');
    },
    selectCreationTool: async (_page, target) => {
      events.push(`selectCreationTool:${target}`);
      return { ok: true };
    },
    submitVerbatimPrompt: async (_page, prompt) => {
      events.push(`submitVerbatimPrompt:${prompt}`);
    },
    waitForGenerationResult: async () => {
      events.push('waitForGenerationResult');
      return {
        status: 'ready',
        replyText: 'Here is your image.',
        chatUrl: 'https://gemini.google.com/app/chat-123',
      };
    },
    downloadGeneratedMedia: async (_page, opts) => {
      events.push('downloadGeneratedMedia');
      const outDir = opts.outputDir ?? makeTempDir('gwm-gen-out-');
      fs.mkdirSync(outDir, { recursive: true });
      const filePath = path.join(outDir, 'generated.png');
      fs.writeFileSync(filePath, 'png-bytes');
      return [
        {
          path: filePath,
          filename: 'generated.png',
          mimeType: 'image/png',
          sizeBytes: 9,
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
    log: () => {},
    ...overrides,
  };

  const origGoto = page.goto.bind(page);
  page.goto = async (url, gotoOpts) => {
    events.push(`goto:${url}`);
    return origGoto(url, gotoOpts);
  };

  return { page, context, deps, getCloseCalls: () => closeCalls };
}

test('runAuthLogin stamps lastLoginAt/emailHint/activeAccount only when state is ready', async () => {
  const home = makeTempDir('gwm-cmd-login-');
  try {
    const events = [];
    const { deps, getCloseCalls } = createFakeBrowserDeps(events, {
      spawnNativeChromeForLogin: async ({ profileDir }) => {
        events.push(`spawnNativeChromeForLogin:${profileDir}`);
        return { exitCode: 0, timedOut: false };
      },
      inspectAuthState: async () => {
        events.push('inspectAuthState');
        return { state: 'ready', emailHint: 'u@example.com', url: GEMINI_URL };
      },
    });

    const res = await runAuthLogin({ account: 'personal', label: 'Personal', homeDir: home }, deps);
    assert.equal(res.status, 'ok');
    assert.equal(res.account, 'personal');
    assert.equal(res.emailHint, 'u@example.com');
    assert.equal(getCloseCalls(), 1);
    assert.ok(events.indexOf('spawnNativeChromeForLogin:' + getProfileDir(home, 'personal')) !== -1);

    const cfg = await loadConfig(home);
    assert.equal(cfg.activeAccount, 'personal');
    assert.equal(cfg.accounts.personal.emailHint, 'u@example.com');
    assert.equal(cfg.accounts.personal.label, 'Personal');
    assert.ok(cfg.accounts.personal.lastLoginAt);

    // Second login attempt cancelled/closed without signing in must NOT overwrite activeAccount or stamp lastLoginAt
    const { deps: unauthedDeps } = createFakeBrowserDeps([], {
      spawnNativeChromeForLogin: async () => ({ exitCode: 0, timedOut: false }),
      inspectAuthState: async () => ({ state: 'auth_required', emailHint: null, url: 'https://accounts.google.com/' }),
    });

    const failedLogin = await runAuthLogin({ account: 'work', homeDir: home }, unauthedDeps);
    assert.equal(failedLogin.status, 'auth_required');

    const cfgAfter = await loadConfig(home);
    assert.equal(cfgAfter.activeAccount, 'personal');
    assert.equal(cfgAfter.accounts.work, undefined);

    // Existing account re-login failing must NOT update lastLoginAt
    const prevLoginAt = cfgAfter.accounts.personal.lastLoginAt;
    const failedRelogin = await runAuthLogin({ account: 'personal', homeDir: home }, unauthedDeps);
    assert.equal(failedRelogin.status, 'auth_required');
    const cfgAfterRelogin = await loadConfig(home);
    assert.equal(cfgAfterRelogin.accounts.personal.lastLoginAt, prevLoginAt);
    assert.equal(cfgAfterRelogin.activeAccount, 'personal');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runAuthList, runAuthUse, runAuthStatus, and runAuthRemove manage accounts and lock safely', async () => {
  const home = makeTempDir('gwm-cmd-auth-');
  try {
    await upsertAccount(home, 'personal', {
      label: 'Personal',
      emailHint: 'p@example.com',
      lastLoginAt: '2026-12-01T10:00:00Z',
      setActiveIfEmpty: true,
    });
    await upsertAccount(home, 'work', {
      label: 'Work',
      emailHint: 'w@example.com',
      lastLoginAt: '2026-12-01T10:05:00Z',
      setActiveIfEmpty: true,
    });
    fs.mkdirSync(getProfileDir(home, 'personal'), { recursive: true });
    fs.mkdirSync(getProfileDir(home, 'work'), { recursive: true });

    const listed = await runAuthList({ homeDir: home }, {
      findChromeExecutable: () => '/usr/bin/google-chrome',
      isPlaywrightAvailable: async () => true,
    });
    assert.equal(listed.ready, true);
    assert.equal(listed.activeAccount, 'personal');
    assert.equal(listed.accounts.length, 2);

    const switched = await runAuthUse({ account: 'work', homeDir: home });
    assert.equal(switched.status, 'ok');
    assert.equal(switched.activeAccount, 'work');

    const unknownUse = await runAuthUse({ account: 'missing', homeDir: home });
    assert.equal(unknownUse.status, 'error');
    assert.match(unknownUse.error, /not found/i);

    const { deps: readyDeps, getCloseCalls } = createFakeBrowserDeps([], {
      inspectAuthState: async () => ({ state: 'ready', emailHint: 'w@example.com', url: GEMINI_URL }),
    });
    const statusOk = await runAuthStatus({ homeDir: home }, readyDeps);
    assert.equal(statusOk.status, 'ok');
    assert.equal(statusOk.account, 'work');
    assert.equal(statusOk.emailHint, 'w@example.com');
    assert.equal(getCloseCalls(), 1);

    const { deps: challengeDeps } = createFakeBrowserDeps([], {
      inspectAuthState: async () => ({ state: 'challenge_required', emailHint: null, url: 'https://gemini.google.com/challenge' }),
    });
    const statusChallenge = await runAuthStatus({ account: 'work', homeDir: home }, challengeDeps);
    assert.equal(statusChallenge.status, 'challenge_required');

    // Removing locked account fails cleanly without deleting profile
    const lock = await acquireAccountLock(home, 'work', { command: 'generate' });
    try {
      const blockedRemove = await runAuthRemove({ account: 'work', yes: true, homeDir: home });
      assert.equal(blockedRemove.status, 'error');
      assert.match(blockedRemove.error, /locked/i);
      assert.equal(fs.existsSync(getProfileDir(home, 'work')), true);
    } finally {
      await lock.release();
    }

    const removed = await runAuthRemove({ account: 'work', yes: true, homeDir: home });
    assert.equal(removed.status, 'ok');
    assert.equal(removed.removed, 'work');
    assert.equal(removed.activeAccount, 'personal');
    assert.equal(fs.existsSync(getProfileDir(home, 'work')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate executes canonical 7-step flow, preserves verbatim prompt, and always cleans up', async () => {
  const home = makeTempDir('gwm-cmd-gen-');
  const outDir = makeTempDir('gwm-cmd-gen-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const rawPrompt = '  Line 1 --keep-dashes\n"quoted" & 🎨 verbatim  ';
    const events = [];
    const { deps, getCloseCalls } = createFakeBrowserDeps(events);

    const res = await runGenerate(
      { target: 'image', prompt: rawPrompt, outputDir: outDir, homeDir: home },
      deps,
    );

    assert.equal(res.status, 'ok');
    assert.equal(res.backend, 'playwright');
    assert.equal(res.account, 'default');
    assert.equal(res.target, 'image');
    assert.equal(res.prompt, rawPrompt);
    assert.equal(res.chatUrl, 'https://gemini.google.com/app/chat-123');
    assert.equal(res.files.length, 1);
    assert.ok(res.files[0].sizeBytes > 0);
    assert.equal(res.replyText, 'Here is your image.');
    assert.equal(res.actionRequired, null);
    assert.equal(res.error, null);
    assert.equal(getCloseCalls(), 1);

    assert.deepEqual(events, [
      'launchPlaywrightContext',
      `goto:${GEMINI_URL}`,
      'inspectAuthState',
      'ensureNewChat',
      'selectCreationTool:image',
      `submitVerbatimPrompt:${rawPrompt}`,
      'waitForGenerationResult',
      'downloadGeneratedMedia',
      'context.close',
    ]);

    // Lock must be released after completion
    assert.equal(fs.existsSync(path.join(home, 'locks', 'default.lock')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('runGenerate retries once on a Gemini transient error and succeeds on the second attempt', async () => {
  const home = makeTempDir('gwm-cmd-gen-retry-');
  const outDir = makeTempDir('gwm-cmd-gen-retry-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    let waitCalls = 0;
    const { deps, getCloseCalls } = createFakeBrowserDeps(events, {
      waitForGenerationResult: async () => {
        events.push('waitForGenerationResult');
        waitCalls += 1;
        if (waitCalls === 1) {
          return {
            status: 'error',
            replyText: 'Something went wrong. Please try again later.',
            chatUrl: 'https://gemini.google.com/app/attempt-1',
            retryable: true,
            error: 'Something went wrong. Please try again later.',
          };
        }
        return {
          status: 'ready',
          replyText: 'Your video is ready!',
          chatUrl: 'https://gemini.google.com/app/attempt-2',
        };
      },
    });

    const res = await runGenerate(
      { target: 'video', prompt: 'a paper boat', outputDir: outDir, homeDir: home, retryDelayMs: 0 },
      deps,
    );

    assert.equal(res.status, 'ok');
    assert.equal(res.chatUrl, 'https://gemini.google.com/app/attempt-2');
    assert.equal(waitCalls, 2);
    assert.equal(getCloseCalls(), 1);
    assert.deepEqual(res.attempts, [
      {
        attempt: 1,
        status: 'error',
        chatUrl: 'https://gemini.google.com/app/attempt-1',
        error: 'Something went wrong. Please try again later.',
      },
      { attempt: 2, status: 'ok', chatUrl: 'https://gemini.google.com/app/attempt-2', error: null },
    ]);
    assert.deepEqual(
      events.filter((e) => e === 'ensureNewChat' || e === 'selectCreationTool:video' || e === 'submitVerbatimPrompt:a paper boat' || e === 'waitForGenerationResult' || e === 'downloadGeneratedMedia'),
      [
        'ensureNewChat',
        'selectCreationTool:video',
        'submitVerbatimPrompt:a paper boat',
        'waitForGenerationResult',
        'ensureNewChat',
        'selectCreationTool:video',
        'submitVerbatimPrompt:a paper boat',
        'waitForGenerationResult',
        'downloadGeneratedMedia',
      ],
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('runGenerate honors maxAttempts 1 and reports the transient error without retrying', async () => {
  const home = makeTempDir('gwm-cmd-gen-noretry-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    let waitCalls = 0;
    const { deps, getCloseCalls } = createFakeBrowserDeps(events, {
      waitForGenerationResult: async () => {
        waitCalls += 1;
        return {
          status: 'error',
          replyText: "I wasn't able to generate the audio track directly right now.",
          chatUrl: 'https://gemini.google.com/app/failed-music',
          retryable: true,
          error: "I wasn't able to generate the audio track directly right now.",
        };
      },
    });

    const res = await runGenerate(
      { target: 'music', prompt: 'a tune', homeDir: home, maxAttempts: 1, retryDelayMs: 0 },
      deps,
    );

    assert.equal(res.status, 'error');
    assert.equal(res.chatUrl, 'https://gemini.google.com/app/failed-music');
    assert.match(res.error, /wasn't able to generate/);
    assert.equal(waitCalls, 1);
    assert.equal(getCloseCalls(), 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate rejects maxAttempts outside 1..5', async () => {
  const home = makeTempDir('gwm-cmd-gen-badattempts-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const { deps } = createFakeBrowserDeps([]);
    const res = await runGenerate(
      { target: 'image', prompt: 'hi', homeDir: home, maxAttempts: 9 },
      deps,
    );
    assert.equal(res.status, 'error');
    assert.match(res.error, /maxAttempts/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI parses --max-attempts for generate in both forms and rejects 9 before any Chrome lookup', () => {
  const home = makeTempDir('gwm-cli-max-attempts-');
  try {
    const env = {
      ...process.env,
      GEMINI_WEB_MEDIA_HOME: home,
      // A bogus path makes the environment check fail loudly if it runs before validation.
      GEMINI_CHROME_PATH: path.join(home, 'no-such-chrome'),
    };

    for (const args of [
      ['generate', '--target', 'image', '--prompt', 'hi', '--max-attempts', '9'],
      ['generate', '--target', 'image', '--prompt', 'hi', '--max-attempts=9'],
    ]) {
      const res = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env });
      assert.notEqual(res.status, 0, args.join(' '));
      const lines = res.stdout.trim().split('\n');
      assert.equal(lines.length, 1, args.join(' '));
      const json = JSON.parse(lines[0]);
      assert.equal(json.status, 'error');
      assert.match(json.error, /between 1 and 5/, args.join(' '));
      assert.doesNotMatch(json.error, /Chrome executable/i, args.join(' '));
      assert.equal(json.actionRequired, null);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate records each submitted attempt with its own chat URL and never reuses a previous one', async () => {
  const home = makeTempDir('gwm-cmd-gen-attempts-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const run = (overrides, opts = {}) =>
      runGenerate({ target: 'image', prompt: 'hi', homeDir: home, retryDelayMs: 0, ...opts }, createFakeBrowserDeps([], overrides).deps);

    // quota, policy, and timeout preserve their chat URL on the single submitted attempt
    {
      const res = await run({
        waitForGenerationResult: async () => ({
          status: 'quota_exceeded',
          replyText: 'Daily limit reached',
          chatUrl: 'https://gemini.google.com/app/q1',
          error: 'Daily limit reached',
        }),
      });
      assert.equal(res.status, 'quota_exceeded');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'quota_exceeded', chatUrl: 'https://gemini.google.com/app/q1', error: 'Daily limit reached' },
      ]);
    }
    {
      const res = await run({
        waitForGenerationResult: async () => ({
          status: 'policy_refused',
          chatUrl: 'https://gemini.google.com/app/p1',
          error: 'Refused',
        }),
      });
      assert.equal(res.status, 'policy_refused');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'policy_refused', chatUrl: 'https://gemini.google.com/app/p1', error: 'Refused' },
      ]);
    }
    {
      const res = await run({
        waitForGenerationResult: async () => ({
          status: 'timeout',
          chatUrl: 'https://gemini.google.com/app/t1',
          error: 'Timed out waiting',
        }),
      });
      assert.equal(res.status, 'timeout');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'timeout', chatUrl: 'https://gemini.google.com/app/t1', error: 'Timed out waiting' },
      ]);
    }

    // exhausted retries keep one entry per submitted attempt
    {
      let waitCalls = 0;
      const res = await run(
        {
          waitForGenerationResult: async () => {
            waitCalls += 1;
            return {
              status: 'error',
              chatUrl: `https://gemini.google.com/app/try-${waitCalls}`,
              retryable: true,
              error: `transient ${waitCalls}`,
            };
          },
        },
        { maxAttempts: 2 },
      );
      assert.equal(res.status, 'error');
      assert.equal(waitCalls, 2);
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'error', chatUrl: 'https://gemini.google.com/app/try-1', error: 'transient 1' },
        { attempt: 2, status: 'error', chatUrl: 'https://gemini.google.com/app/try-2', error: 'transient 2' },
      ]);
      assert.equal(res.chatUrl, 'https://gemini.google.com/app/try-2');
    }

    // a later attempt failing at tool selection adds no entry for that attempt
    {
      let selectCalls = 0;
      const res = await run(
        {
          selectCreationTool: async () => {
            selectCalls += 1;
            return selectCalls === 1 ? { ok: true } : { ok: false, status: 'tool_unavailable', error: 'tool gone' };
          },
          waitForGenerationResult: async () => ({
            status: 'error',
            chatUrl: 'https://gemini.google.com/app/first-attempt',
            retryable: true,
            error: 'transient',
          }),
        },
        { maxAttempts: 2 },
      );
      assert.equal(res.status, 'tool_unavailable');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'error', chatUrl: 'https://gemini.google.com/app/first-attempt', error: 'transient' },
      ]);
    }

    // exceptions thrown from submit, wait, and download still record the attempt
    {
      const res = await run({
        submitVerbatimPrompt: async () => {
          throw new Error('Composer disappeared');
        },
      });
      assert.equal(res.status, 'error');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'error', chatUrl: null, error: 'Composer disappeared' },
      ]);
    }
    {
      const res = await run({
        waitForGenerationResult: async () => {
          throw new Error('Wait exploded');
        },
      });
      assert.equal(res.status, 'error');
      assert.deepEqual(res.attempts, [
        { attempt: 1, status: 'error', chatUrl: null, error: 'Wait exploded' },
      ]);
    }
    {
      const res = await run({
        downloadGeneratedMedia: async () => {
          throw new Error('Download exploded');
        },
      });
      assert.equal(res.status, 'error');
      assert.deepEqual(res.attempts, [
        {
          attempt: 1,
          status: 'error',
          chatUrl: 'https://gemini.google.com/app/chat-123',
          error: 'Download exploded',
        },
      ]);
    }

    // a bare /app URL is not a chat URL for the attempt entry
    {
      const res = await run({
        waitForGenerationResult: async () => ({
          status: 'ready',
          replyText: 'done',
          chatUrl: GEMINI_URL,
        }),
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.chatUrl, GEMINI_URL);
      assert.deepEqual(res.attempts, [{ attempt: 1, status: 'ok', chatUrl: null, error: null }]);
    }

    // a stale page URL left over from an earlier attempt is never copied into the next entry
    {
      let waitCalls = 0;
      const { deps, page } = createFakeBrowserDeps([], {
        ensureNewChat: async (currentPage) => {
          if (waitCalls >= 1) {
            currentPage.setUrl('https://gemini.google.com/app/first-chat');
          }
        },
        waitForGenerationResult: async () => {
          waitCalls += 1;
          if (waitCalls === 1) {
            return {
              status: 'error',
              chatUrl: 'https://gemini.google.com/app/first-chat',
              retryable: true,
              error: 'transient',
            };
          }
          return { status: 'error', retryable: false, error: 'stale page url' };
        },
      });
      const res = await runGenerate(
        { target: 'image', prompt: 'hi', homeDir: home, retryDelayMs: 0, maxAttempts: 2 },
        deps,
      );
      assert.equal(res.status, 'error');
      assert.deepEqual(res.attempts, [
        {
          attempt: 1,
          status: 'error',
          chatUrl: 'https://gemini.google.com/app/first-chat',
          error: 'transient',
        },
        { attempt: 2, status: 'error', chatUrl: null, error: 'stale page url' },
      ]);
      assert.equal(page.url(), 'https://gemini.google.com/app/first-chat');
    }

    // no submission -> no attempts field at all
    {
      const res = await run({
        selectCreationTool: async () => ({ ok: false, status: 'tool_unavailable', error: 'No tool' }),
      });
      assert.equal(res.status, 'tool_unavailable');
      assert.equal(Object.hasOwn(res, 'attempts'), false);
      assert.deepEqual(Object.keys(res).sort(), [
        'account', 'actionRequired', 'backend', 'chatUrl', 'error', 'files', 'prompt', 'replyText', 'status', 'target',
      ]);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function pngBytes(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function fakeDownloadWriting(bytes, filename, mimeType) {
  return async (_page, opts) => {
    const outDir = opts.outputDir ?? makeTempDir('gwm-verify-out-');
    fs.mkdirSync(outDir, { recursive: true });
    const filePath = path.join(outDir, filename);
    fs.writeFileSync(filePath, bytes);
    return [{ path: filePath, filename, mimeType, sizeBytes: bytes.length }];
  };
}

test('runGenerate --verify adds content verification and keeps files on mismatch without retrying', async () => {
  const home = makeTempDir('gwm-cmd-gen-verify-');
  const outDir = makeTempDir('gwm-cmd-gen-verify-out-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const png = pngBytes(64, 48);

    let waitCalls = 0;
    let selectCalls = 0;
    const okDeps = createFakeBrowserDeps([], {
      selectCreationTool: async () => {
        selectCalls += 1;
        return { ok: true };
      },
      waitForGenerationResult: async () => {
        waitCalls += 1;
        return { status: 'ready', replyText: 'here you go', chatUrl: 'https://gemini.google.com/app/v1' };
      },
      downloadGeneratedMedia: fakeDownloadWriting(png, 'verified.png', 'image/png'),
    }).deps;

    const okRes = await runGenerate(
      { target: 'image', prompt: 'hi', outputDir: outDir, homeDir: home, verify: true },
      okDeps,
    );
    assert.equal(okRes.status, 'ok');
    assert.equal(waitCalls, 1);
    assert.equal(selectCalls, 1);
    assert.deepEqual(okRes.files[0].verification, {
      ok: true,
      format: 'png',
      width: 64,
      height: 48,
      error: null,
    });
    assert.deepEqual(okRes.attempts, [
      { attempt: 1, status: 'ok', chatUrl: 'https://gemini.google.com/app/v1', error: null },
    ]);

    // Target image/video mismatch: status error, files kept, generation never retried.
    waitCalls = 0;
    selectCalls = 0;
    const mismatchOut = makeTempDir('gwm-cmd-gen-verify-bad-');
    try {
      const mismatchDeps = createFakeBrowserDeps([], {
        selectCreationTool: async () => {
          selectCalls += 1;
          return { ok: true };
        },
        waitForGenerationResult: async () => {
          waitCalls += 1;
          return { status: 'ready', replyText: 'here you go', chatUrl: 'https://gemini.google.com/app/v2' };
        },
        downloadGeneratedMedia: fakeDownloadWriting(png, 'mismatch.png', 'image/png'),
      }).deps;

      const badRes = await runGenerate(
        {
          target: 'video',
          prompt: 'hi',
          outputDir: mismatchOut,
          homeDir: home,
          verify: true,
          retryDelayMs: 0,
        },
        mismatchDeps,
      );
      assert.equal(badRes.status, 'error');
      assert.equal(waitCalls, 1);
      assert.equal(selectCalls, 1);
      assert.equal(badRes.files.length, 1);
      assert.equal(badRes.files[0].verification.ok, false);
      assert.equal(badRes.files[0].verification.format, 'png');
      assert.match(badRes.files[0].verification.error, /png/);
      assert.match(badRes.error, /verification/i);
      assert.ok(badRes.actionRequired);
      assert.equal(badRes.attempts.length, 1);
      assert.equal(badRes.attempts[0].status, 'error');
      assert.match(badRes.attempts[0].error, /verification/i);
      assert.equal(fs.existsSync(badRes.files[0].path), true);
      assert.ok(badRes.files[0].sizeBytes > 0);
    } finally {
      fs.rmSync(mismatchOut, { recursive: true, force: true });
    }

    // Without --verify, files stay exactly as before.
    const plainDeps = createFakeBrowserDeps([], {
      downloadGeneratedMedia: fakeDownloadWriting(png, 'plain.png', 'image/png'),
    }).deps;
    const plainRes = await runGenerate(
      { target: 'image', prompt: 'hi', homeDir: home },
      plainDeps,
    );
    assert.equal(plainRes.status, 'ok');
    assert.equal(Object.hasOwn(plainRes.files[0], 'verification'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

function verifiedAttach(port = 9333, ownerPid = 4242) {
  return async () => ({
    ok: true,
    reason: 'verified',
    port,
    ownerPid,
    commandLine: null,
    verification: null,
    error: null,
  });
}

function unverifiedAttach(reason, port = null, ownerPid = 4242) {
  return async () => ({
    ok: false,
    reason,
    port,
    ownerPid,
    commandLine: null,
    verification: null,
    error: null,
  });
}

test('runGenerate refuses to launch Playwright when the Chrome profile is already in use without a CDP endpoint', async () => {
  const home = makeTempDir('gwm-cmd-gen-busy-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const { deps } = createFakeBrowserDeps(events, {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      resolveCdpAttachTarget: unverifiedAttach('no-debugging-port'),
    });
    const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

    assert.equal(res.status, 'error');
    assert.match(res.actionRequired, /in use by PID 4242/);
    assert.match(res.actionRequired, /not started with --remote-debugging-port/);
    assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
    assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/);
    assert.doesNotMatch(res.actionRequired, /recover/i);
    assert.doesNotMatch(res.actionRequired, /same account/i);
    assert.equal(events.includes('launchPlaywrightContext'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate preflight reports a verified same-account Chrome with its real CDP port', async () => {
  const home = makeTempDir('gwm-cmd-gen-verified-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });

    for (const port of [9333, 9555]) {
      const events = [];
      const { deps } = createFakeBrowserDeps(events, {
        isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
        resolveCdpAttachTarget: verifiedAttach(port),
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

      assert.equal(res.status, 'error');
      assert.equal(res.backend, 'playwright');
      assert.equal(res.account, 'default');
      assert.equal(res.target, 'image');
      assert.equal(res.prompt, 'hi');
      assert.equal(res.chatUrl, null);
      assert.deepEqual(res.files, []);
      assert.equal(res.replyText, '');
      assert.match(res.actionRequired, /same account's Chrome/);
      assert.match(res.actionRequired, /in use by PID 4242/);
      assert.match(res.actionRequired, new RegExp(`CDP port ${port}`));
      assert.match(res.actionRequired, /backend=chrome-mcp/);
      assert.match(
        res.actionRequired,
        /recover --chat-url <url> --target image --account default/,
      );
      if (port === 9333) {
        assert.equal(res.actionRequired.includes('GEMINI_CHROME_CDP_PORT'), false);
      } else {
        assert.match(res.actionRequired, /GEMINI_CHROME_CDP_PORT=9555/);
      }
      assert.match(res.error, /already in use/i);
      assert.match(res.error, /PID 4242/);
      assert.equal(events.includes('launchPlaywrightContext'), false);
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
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate preflight never claims same-account for a mismatched or unverifiable endpoint', async () => {
  const home = makeTempDir('gwm-cmd-gen-verifyfail-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const events = [];
    const { deps } = createFakeBrowserDeps(events, {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      resolveCdpAttachTarget: unverifiedAttach('verification-failed', 9555),
    });
    const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

    assert.equal(res.status, 'error');
    assert.match(res.actionRequired, /CDP port 9555 could not be verified/);
    assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
    assert.doesNotMatch(res.actionRequired, /same account/i);
    assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/);
    assert.doesNotMatch(res.actionRequired, /recover/i);
    assert.equal(events.includes('launchPlaywrightContext'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate preflight falls back to the generic message when diagnosis throws or hangs', async () => {
  const home = makeTempDir('gwm-cmd-gen-diagnosis-fail-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });

    {
      const events = [];
      const { deps } = createFakeBrowserDeps(events, {
        isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
        resolveCdpAttachTarget: async () => {
          throw new Error('diagnosis exploded');
        },
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'error');
      assert.match(res.actionRequired, /in use by PID 4242/);
      assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
      assert.doesNotMatch(res.actionRequired, /same account/i);
      assert.equal(events.includes('launchPlaywrightContext'), false);
    }

    {
      const events = [];
      const { deps } = createFakeBrowserDeps(events, {
        isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
        resolveCdpAttachTarget: () => new Promise(() => {}),
        profileDiagnosisTimeoutMs: 25,
      });
      const started = Date.now();
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `expected a bounded diagnosis, took ${elapsed}ms`);
      assert.equal(res.status, 'error');
      assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
      assert.doesNotMatch(res.actionRequired, /same account/i);
      assert.equal(events.includes('launchPlaywrightContext'), false);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate catch path diagnoses the holder instead of always suggesting chrome-mcp', async () => {
  const home = makeTempDir('gwm-cmd-gen-singleton-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });

    // Preflight sees a free profile; the launch then loses the race to a verified chrome-mcp Chrome.
    {
      let profileChecks = 0;
      let launchCalls = 0;
      const { deps } = createFakeBrowserDeps([], {
        isProfileInUse: async () =>
          profileChecks++ === 0 ? { inUse: false, pid: null } : { inUse: true, pid: 4242 },
        resolveCdpAttachTarget: verifiedAttach(9333),
        launchPlaywrightContext: async () => {
          launchCalls += 1;
          throw new Error(
            'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
          );
        },
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

      assert.equal(res.status, 'error');
      assert.match(res.error, /already in use/i);
      assert.match(res.actionRequired, /same account's Chrome/);
      assert.match(res.actionRequired, /in use by PID 4242/);
      assert.match(res.actionRequired, /backend=chrome-mcp/);
      assert.equal(profileChecks, 2);
      assert.equal(launchCalls, 1);
    }

    // No holder can be found in the catch path: close-and-retry, no false chrome-mcp advice.
    {
      const { deps } = createFakeBrowserDeps([], {
        isProfileInUse: async () => ({ inUse: false, pid: null }),
        launchPlaywrightContext: async () => {
          throw new Error(
            'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
          );
        },
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

      assert.equal(res.status, 'error');
      assert.match(res.error, /already in use/i);
      assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
      assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/);
      assert.doesNotMatch(res.actionRequired, /same account/i);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate reports a concurrent account lock before inspecting the profile', async () => {
  const home = makeTempDir('gwm-cmd-gen-lockorder-');
  try {
    await upsertAccount(home, 'default', { setActiveIfEmpty: true });
    const lock = await acquireAccountLock(home, 'default', { command: 'generate:image' });
    try {
      let profileChecks = 0;
      const { deps } = createFakeBrowserDeps([], {
        isProfileInUse: async () => {
          profileChecks += 1;
          return { inUse: true, pid: 4242 };
        },
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);

      assert.equal(res.status, 'error');
      assert.match(res.error, /locked/i);
      assert.doesNotMatch(res.error, /profile/i);
      assert.equal(profileChecks, 0);
    } finally {
      await lock.release();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('auth status and auth login map a raw ProcessSingleton failure to an actionable error', async () => {
  const home = makeTempDir('gwm-cmd-auth-singleton-');
  try {
    await upsertAccount(home, 'work', { setActiveIfEmpty: true });
    const singletonError = () =>
      new Error(
        'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
      );

    const statusDeps = createFakeBrowserDeps([], {
      isProfileInUse: async () => ({ inUse: false, pid: null }),
      launchPlaywrightContext: async () => {
        throw singletonError();
      },
    }).deps;
    const statusRes = await runAuthStatus({ account: 'work', homeDir: home }, statusDeps);
    assert.equal(statusRes.status, 'error');
    assert.match(statusRes.error, /already in use/i);
    assert.match(statusRes.actionRequired, /Close that Chrome window/);
    assert.doesNotMatch(statusRes.actionRequired, /backend=chrome-mcp/);
    assert.doesNotMatch(statusRes.actionRequired, /ProcessSingleton/);

    const loginDeps = createFakeBrowserDeps([], {
      isProfileInUse: async () => ({ inUse: false, pid: null }),
      spawnNativeChromeForLogin: async () => ({ exitCode: 0, timedOut: false }),
      launchPlaywrightContext: async () => {
        throw singletonError();
      },
    }).deps;
    const loginRes = await runAuthLogin({ account: 'work', homeDir: home }, loginDeps);
    assert.equal(loginRes.status, 'error');
    assert.match(loginRes.error, /already in use/i);
    assert.match(loginRes.actionRequired, /Close that Chrome window/);
    assert.doesNotMatch(loginRes.actionRequired, /backend=chrome-mcp/);
    assert.doesNotMatch(loginRes.actionRequired, /ProcessSingleton/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('auth login and auth status catch paths point at the verified same-account Chrome window', async () => {
  const home = makeTempDir('gwm-cmd-auth-verified-holder-');
  try {
    await upsertAccount(home, 'work', { setActiveIfEmpty: true });
    const singletonError = () =>
      new Error(
        'browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.',
      );

    let loginLaunchCalls = 0;
    const loginDeps = createFakeBrowserDeps([], {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      resolveCdpAttachTarget: verifiedAttach(9333),
      spawnNativeChromeForLogin: async () => ({ exitCode: 0, timedOut: false }),
      launchPlaywrightContext: async () => {
        loginLaunchCalls += 1;
        throw singletonError();
      },
    }).deps;
    const loginRes = await runAuthLogin({ account: 'work', homeDir: home }, loginDeps);
    assert.equal(loginRes.status, 'error');
    assert.equal(loginRes.state, null);
    assert.equal(loginRes.emailHint, null);
    assert.match(loginRes.error, /already in use/i);
    assert.match(loginRes.actionRequired, /same account's Chrome/);
    assert.match(loginRes.actionRequired, /in use by PID 4242/);
    assert.match(loginRes.actionRequired, /CDP port 9333/);
    assert.match(loginRes.actionRequired, /Sign in directly in that open Chrome window/);
    assert.match(loginRes.actionRequired, /auth login --account work/);
    assert.doesNotMatch(loginRes.actionRequired, /recover/i);
    assert.equal(loginLaunchCalls, 1);

    let statusLaunchCalls = 0;
    const statusDeps = createFakeBrowserDeps([], {
      isProfileInUse: async () => ({ inUse: true, pid: 4242 }),
      resolveCdpAttachTarget: verifiedAttach(9333),
      launchPlaywrightContext: async () => {
        statusLaunchCalls += 1;
        throw singletonError();
      },
    }).deps;
    const statusRes = await runAuthStatus({ account: 'work', homeDir: home }, statusDeps);
    assert.equal(statusRes.status, 'error');
    assert.equal(statusRes.state, null);
    assert.equal(statusRes.url, null);
    assert.match(statusRes.actionRequired, /same account's Chrome/);
    assert.match(statusRes.actionRequired, /Check the sign-in directly in that open Chrome window/);
    assert.match(statusRes.actionRequired, /auth status --account work/);
    assert.doesNotMatch(statusRes.actionRequired, /recover/i);
    assert.equal(statusLaunchCalls, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runGenerate handles all halting statuses, captureDiagnostics, and lock conflicts', async () => {
  const home = makeTempDir('gwm-cmd-gen-err-');
  try {
    await upsertAccount(home, 'acct1', { setActiveIfEmpty: true });

    // auth_required
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        inspectAuthState: async () => ({ state: 'auth_required', emailHint: null, url: 'https://accounts.google.com/' }),
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'auth_required');
      assert.equal(getCloseCalls(), 1);
      assert.equal(fs.existsSync(path.join(home, 'locks', 'acct1.lock')), false);
    }

    // challenge_required
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        inspectAuthState: async () => ({ state: 'challenge_required', emailHint: null, url: 'https://gemini.google.com/challenge' }),
      });
      const res = await runGenerate({ target: 'video', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'challenge_required');
      assert.equal(getCloseCalls(), 1);
    }

    // tool_unavailable
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        selectCreationTool: async () => ({ ok: false, status: 'tool_unavailable', error: 'No music tool' }),
      });
      const res = await runGenerate({ target: 'music', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'tool_unavailable');
      assert.match(res.error, /music/i);
      assert.equal(getCloseCalls(), 1);
    }

    // ui_changed triggers captureDiagnostics
    {
      const events = [];
      const { deps, getCloseCalls } = createFakeBrowserDeps(events, {
        selectCreationTool: async () => ({ ok: false, status: 'ui_changed', error: 'Tools button missing' }),
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'ui_changed');
      assert.ok(events.some((e) => e.startsWith('captureDiagnostics:')));
      assert.equal(getCloseCalls(), 1);
    }

    // quota_exceeded
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        waitForGenerationResult: async () => ({
          status: 'quota_exceeded',
          replyText: 'Daily limit reached',
          chatUrl: 'https://gemini.google.com/app/q1',
          error: 'Daily limit reached',
        }),
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'quota_exceeded');
      assert.equal(res.chatUrl, 'https://gemini.google.com/app/q1');
      assert.equal(getCloseCalls(), 1);
    }

    // policy_refused
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        waitForGenerationResult: async () => ({
          status: 'policy_refused',
          replyText: 'Cannot create due to safety policy',
          chatUrl: 'https://gemini.google.com/app/p1',
          error: 'Cannot create due to safety policy',
        }),
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'policy_refused');
      assert.equal(res.replyText, 'Cannot create due to safety policy');
      assert.equal(getCloseCalls(), 1);
    }

    // timeout preserves chatUrl and triggers captureDiagnostics
    {
      const events = [];
      const { deps, getCloseCalls } = createFakeBrowserDeps(events, {
        waitForGenerationResult: async () => ({
          status: 'timeout',
          replyText: '',
          chatUrl: 'https://gemini.google.com/app/t1',
          error: 'Timed out waiting',
        }),
      });
      const res = await runGenerate({ target: 'video', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'timeout');
      assert.equal(res.chatUrl, 'https://gemini.google.com/app/t1');
      assert.ok(events.some((e) => e.startsWith('captureDiagnostics:')));
      assert.equal(getCloseCalls(), 1);
    }

    // error mid-flight still closes context and releases lock
    {
      const { deps, getCloseCalls } = createFakeBrowserDeps([], {
        submitVerbatimPrompt: async () => {
          throw new Error('Composer disappeared');
        },
      });
      const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
      assert.equal(res.status, 'error');
      assert.match(res.error, /Composer disappeared/);
      assert.equal(getCloseCalls(), 1);
      assert.equal(fs.existsSync(path.join(home, 'locks', 'acct1.lock')), false);
    }

    // lock conflict returns error without touching browser
    {
      const lock = await acquireAccountLock(home, 'acct1', { command: 'generate' });
      try {
        const events = [];
        const { deps } = createFakeBrowserDeps(events);
        const res = await runGenerate({ target: 'image', prompt: 'hi', homeDir: home }, deps);
        assert.equal(res.status, 'error');
        assert.match(res.error, /locked/i);
        assert.deepEqual(events, []);
      } finally {
        await lock.release();
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runDownloadsSnapshot and runDownloadsCollect capture snapshot and collect new files', async () => {
  const tmp = makeTempDir('gwm-cmd-dl-');
  try {
    const dlDir = path.join(tmp, 'downloads');
    const outDir = path.join(tmp, 'out');
    const snapFile = path.join(tmp, 'snapshot.json');
    fs.mkdirSync(dlDir, { recursive: true });
    fs.writeFileSync(path.join(dlDir, 'existing.png'), 'old');

    const snapRes = await runDownloadsSnapshot({ downloadDir: dlDir, outFile: snapFile });
    assert.equal(snapRes.status, 'ok');
    assert.equal(snapRes.snapshotPath, snapFile);
    assert.ok(snapRes.snapshot.entries['existing.png']);
    assert.equal(fs.existsSync(snapFile), true);

    setTimeout(() => {
      fs.writeFileSync(path.join(dlDir, 'new-art.png'), 'new-image-bytes');
    }, 40);

    const collectRes = await runDownloadsCollect({
      snapshotPath: snapFile,
      target: 'image',
      outputDir: outDir,
      timeoutSec: 2,
      pollMs: 25,
      settleMs: 30,
      mode: 'copy',
      minFiles: 1,
    });
    assert.equal(collectRes.status, 'ok');
    assert.equal(collectRes.files.length, 1);
    assert.equal(collectRes.files[0].filename, 'new-art.png');
    assert.equal(collectRes.files[0].sizeBytes, 15);
    assert.equal(fs.existsSync(path.join(outDir, 'new-art.png')), true);

    const snapAfter = await runDownloadsSnapshot({ downloadDir: dlDir });
    const timeoutRes = await runDownloadsCollect({
      snapshot: snapAfter.snapshot,
      target: 'image',
      outputDir: outDir,
      timeoutMs: 100,
      pollMs: 20,
      settleMs: 20,
    });
    assert.equal(timeoutRes.status, 'timeout');
    assert.deepEqual(timeoutRes.files, []);

    let waitCalled = false;
    const startMs = Date.now();
    const invalidModeRes = await runDownloadsCollect(
      {
        snapshot: snapAfter.snapshot,
        target: 'image',
        outputDir: outDir,
        mode: 'link',
        timeoutSec: 10,
      },
      {
        waitForNewDownloads: async () => {
          waitCalled = true;
          throw new Error('waitForNewDownloads must not be called on invalid mode');
        },
      },
    );
    const elapsedMs = Date.now() - startMs;
    assert.equal(invalidModeRes.status, 'error');
    assert.deepEqual(invalidModeRes.files, []);
    assert.match(invalidModeRes.error, /invalid collect mode/i);
    assert.equal(waitCalled, false);
    assert.ok(elapsedMs < 1000, `Expected immediate validation failure, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runAuthLogin handles timeout and challenge_required without modifying config', async () => {
  const home = makeTempDir('gwm-cmd-login-edge-');
  try {
    await upsertAccount(home, 'existing', {
      emailHint: 'e@example.com',
      lastLoginAt: '2026-12-01T00:00:00Z',
      setActiveIfEmpty: true,
    });

    const { deps: timeoutDeps } = createFakeBrowserDeps([], {
      spawnNativeChromeForLogin: async () => ({ exitCode: null, timedOut: true }),
    });
    const timeoutRes = await runAuthLogin({ account: 'newacct', timeoutSec: 1, homeDir: home }, timeoutDeps);
    assert.equal(timeoutRes.status, 'timeout');

    const { deps: challengeDeps } = createFakeBrowserDeps([], {
      spawnNativeChromeForLogin: async () => ({ exitCode: 0, timedOut: false }),
      inspectAuthState: async () => ({ state: 'challenge_required', emailHint: null, url: 'https://gemini.google.com/challenge' }),
    });
    const challengeRes = await runAuthLogin({ account: 'newacct', homeDir: home }, challengeDeps);
    assert.equal(challengeRes.status, 'challenge_required');

    const cfg = await loadConfig(home);
    assert.equal(cfg.activeAccount, 'existing');
    assert.equal(cfg.accounts.newacct, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI subprocess outputs single JSON on stdout and proper exit codes', async () => {
  const home = makeTempDir('gwm-cli-sub-');
  const dlDir = makeTempDir('gwm-cli-dl-');
  const outDir = makeTempDir('gwm-cli-out-');
  try {
    const env = { ...process.env, GEMINI_WEB_MEDIA_HOME: home };

    const helpOut = execFileSync('node', [CLI_PATH, '--help'], { encoding: 'utf8', env });
    assert.match(helpOut, /gemini-web-media/);
    assert.match(helpOut, /generate/);
    assert.match(helpOut, /downloads/);

    const listStdout = execFileSync('node', [CLI_PATH, 'auth', 'list', '--json'], {
      encoding: 'utf8',
      env,
    });
    const listLines = listStdout.trim().split('\n');
    assert.equal(listLines.length, 1);
    const listJson = JSON.parse(listLines[0]);
    assert.equal(typeof listJson.ready, 'boolean');
    assert.deepEqual(listJson.accounts, []);

    const invalidTarget = spawnSync(
      'node',
      [CLI_PATH, 'generate', '--target', 'invalid', '--prompt', 'hello'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(invalidTarget.status, 0);
    const errLines = invalidTarget.stdout.trim().split('\n');
    assert.equal(errLines.length, 1);
    const errJson = JSON.parse(errLines[0]);
    assert.equal(errJson.status, 'error');
    assert.match(errJson.error, /invalid target/i);

    const mutualExcl = spawnSync(
      'node',
      [CLI_PATH, 'generate', '--target', 'image', '--prompt', 'hi', '--output', 'a.png', '--output-dir', outDir],
      { encoding: 'utf8', env },
    );
    assert.notEqual(mutualExcl.status, 0);
    assert.equal(JSON.parse(mutualExcl.stdout.trim()).status, 'error');

    // Auth use & remove via CLI subprocess
    await upsertAccount(home, 'alpha', { setActiveIfEmpty: true });
    await upsertAccount(home, 'beta', { setActiveIfEmpty: true });
    const useRun = spawnSync('node', [CLI_PATH, 'auth', 'use', 'beta'], { encoding: 'utf8', env });
    assert.equal(useRun.status, 0);
    assert.equal(JSON.parse(useRun.stdout.trim()).activeAccount, 'beta');

    const removeRun = spawnSync('node', [CLI_PATH, 'auth', 'remove', 'beta', '--yes'], { encoding: 'utf8', env });
    assert.equal(removeRun.status, 0);
    const removeJson = JSON.parse(removeRun.stdout.trim());
    assert.equal(removeJson.removed, 'beta');
    assert.equal(removeJson.activeAccount, 'alpha');

    // Downloads snapshot & collect via CLI subprocess
    const snapFile = path.join(home, 'dl-snap.json');
    const snapRun = spawnSync(
      'node',
      [CLI_PATH, 'downloads', 'snapshot', '--download-dir', dlDir, '--output', snapFile],
      { encoding: 'utf8', env },
    );
    assert.equal(snapRun.status, 0);
    const snapJson = JSON.parse(snapRun.stdout.trim());
    assert.equal(snapJson.status, 'ok');
    assert.equal(fs.existsSync(snapFile), true);

    fs.writeFileSync(path.join(dlDir, 'cli-video.mp4'), 'video-bytes');
    const collectRun = spawnSync(
      'node',
      [
        CLI_PATH,
        'downloads',
        'collect',
        '--snapshot',
        snapFile,
        '--target',
        'video',
        '--output-dir',
        outDir,
        '--timeout',
        '2',
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(collectRun.status, 0);
    const collectJson = JSON.parse(collectRun.stdout.trim());
    assert.equal(collectJson.status, 'ok');
    assert.equal(collectJson.files[0].filename, 'cli-video.mp4');
    assert.equal(collectJson.files[0].mimeType, 'video/mp4');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dlDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
