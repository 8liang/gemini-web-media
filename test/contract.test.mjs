import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GEMINI_URL,
  DEFAULT_TIMEOUTS_SEC,
  VALID_TARGETS,
  VALID_BACKENDS,
  VALID_STATUSES,
  ACCOUNT_NAME_RE,
  DEFAULT_DOWNLOAD_POLL_MS,
  CHROME_CANDIDATE_PATHS,
  LOCATORS,
} from '../scripts/lib/constants.mjs';
import {
  parseCliArgs,
  resolvePromptInput,
  resolveOutputPaths,
  buildResult,
  buildAuthListResult,
} from '../scripts/lib/contract.mjs';

test('constants match spec enums, timeouts, and bilingual locators', () => {
  assert.equal(GEMINI_URL, 'https://gemini.google.com/app');
  assert.deepEqual(VALID_TARGETS, ['image', 'video', 'music']);
  assert.deepEqual(VALID_BACKENDS, ['auto', 'playwright', 't3-preview', 'chrome-mcp']);
  assert.deepEqual(VALID_STATUSES, [
    'ok',
    'auth_required',
    'challenge_required',
    'quota_exceeded',
    'policy_refused',
    'tool_unavailable',
    'ui_changed',
    'timeout',
    'error',
  ]);
  assert.deepEqual(DEFAULT_TIMEOUTS_SEC, { image: 180, music: 300, video: 480 });
  assert.equal(DEFAULT_DOWNLOAD_POLL_MS, 300);
  assert.ok(ACCOUNT_NAME_RE instanceof RegExp);
  assert.ok(ACCOUNT_NAME_RE.test('default'));
  assert.ok(ACCOUNT_NAME_RE.test('work.acct_1-a'));
  assert.equal(ACCOUNT_NAME_RE.test('../bad'), false);
  assert.ok(Array.isArray(CHROME_CANDIDATE_PATHS.darwin));
  assert.ok(Array.isArray(CHROME_CANDIDATE_PATHS.linux));
  assert.ok(Array.isArray(CHROME_CANDIDATE_PATHS.win32));

  for (const key of [
    'newChat',
    'toolsMenuButton',
    'moreTools',
    'activeToolChip',
    'composer',
    'sendButton',
    'stopButton',
    'downloadButton',
    'signInIndicators',
    'challengeIndicators',
    'quotaIndicators',
    'refusalIndicators',
    'accountAvatar',
  ]) {
    assert.ok(Array.isArray(LOCATORS[key]) && LOCATORS[key].length >= 2, `LOCATORS.${key} should be non-empty array`);
  }

  assert.ok(LOCATORS.targetTools.image.includes('制作图片'));
  assert.ok(LOCATORS.targetTools.image.includes('Create image'));
  assert.ok(LOCATORS.targetTools.video.includes('制作视频'));
  assert.ok(LOCATORS.targetTools.video.includes('Create video'));
  assert.ok(LOCATORS.targetTools.music.includes('制作音乐'));
  assert.ok(LOCATORS.targetTools.music.includes('Create music'));

  assert.equal(LOCATORS.quotaIndicators.includes('稍后再试'), false);
  assert.equal(LOCATORS.quotaIndicators.includes('try again later'), false);
});

test('parseCliArgs parses auth, downloads, generate, --flag=value, booleans, and --prompt=-', () => {
  const login = parseCliArgs(['auth', 'login', '--account', 'work', '--timeout', '300']);
  assert.deepEqual(login, {
    command: 'auth',
    subcommand: 'login',
    positionals: [],
    flags: { account: 'work', timeout: '300' },
  });

  const authUse = parseCliArgs(['auth', 'use', 'personal']);
  assert.deepEqual(authUse, {
    command: 'auth',
    subcommand: 'use',
    positionals: ['personal'],
    flags: {},
  });

  const dlCollect = parseCliArgs(['downloads', 'collect', '--snapshot', '/tmp/s.json', '--min-files', '2']);
  assert.deepEqual(dlCollect, {
    command: 'downloads',
    subcommand: 'collect',
    positionals: [],
    flags: { snapshot: '/tmp/s.json', 'min-files': '2' },
  });

  const gen = parseCliArgs(['generate', '--target=image', '--prompt=--style raw "hi"', '--headed']);
  assert.equal(gen.command, 'generate');
  assert.equal(gen.subcommand, undefined);
  assert.equal(gen.flags.target, 'image');
  assert.equal(gen.flags.prompt, '--style raw "hi"');
  assert.equal(gen.flags.headed, true);

  const genWithPositional = parseCliArgs(['generate', 'extra-token', '--target', 'image', '--prompt', '--dash-leading']);
  assert.equal(genWithPositional.command, 'generate');
  assert.equal(genWithPositional.subcommand, undefined);
  assert.deepEqual(genWithPositional.positionals, ['extra-token']);
  assert.equal(genWithPositional.flags.prompt, '--dash-leading');

  const stdinGen = parseCliArgs(['generate', '--target', 'music', '--prompt', '-']);
  assert.equal(stdinGen.flags.prompt, '-');

  const shortHelp = parseCliArgs(['-h']);
  assert.equal(shortHelp.flags.help, true);

  const eqEmpty = parseCliArgs(['generate', '--prompt=']);
  assert.equal(eqEmpty.flags.prompt, '');

  assert.throws(() => parseCliArgs(['generate', '--prompt']), /missing value/i);

  assert.equal(parseCliArgs(['auth', 'remove', 'acct', '--yes=0']).flags.yes, false);
  assert.equal(parseCliArgs(['auth', 'remove', 'acct', '--yes=no']).flags.yes, false);
  assert.equal(parseCliArgs(['auth', 'remove', 'acct', '--yes=NO']).flags.yes, false);
  assert.equal(parseCliArgs(['generate', '--headed=1']).flags.headed, true);
  assert.equal(parseCliArgs(['generate', '--headed=yes']).flags.headed, true);
  assert.equal(parseCliArgs(['generate', '--headed=YES']).flags.headed, true);
  assert.equal(parseCliArgs(['generate', '--headed=false']).flags.headed, false);
  assert.equal(parseCliArgs(['generate', '--headed=true']).flags.headed, true);
  assert.equal(parseCliArgs(['generate', '--headed=']).flags.headed, true);
  assert.throws(() => parseCliArgs(['generate', '--headed=maybe']), /invalid boolean/i);

  const maxAttemptsSpace = parseCliArgs(['generate', '--max-attempts', '3']);
  assert.equal(maxAttemptsSpace.flags['max-attempts'], '3');
  assert.deepEqual(maxAttemptsSpace.positionals, []);
  assert.equal(parseCliArgs(['generate', '--max-attempts=4']).flags['max-attempts'], '4');

  const verify = parseCliArgs(['generate', '--verify']);
  assert.equal(verify.flags.verify, true);
  const verifyRecover = parseCliArgs(['recover', '--verify', '--chat-url', 'https://gemini.google.com/app/abc']);
  assert.equal(verifyRecover.flags.verify, true);
  assert.equal(parseCliArgs(['generate', '--verify=false']).flags.verify, false);
  assert.throws(() => parseCliArgs(['generate', '--verify=maybe']), /invalid boolean/i);
});

test('resolvePromptInput preserves verbatim text including leading dashes, quotes, newlines, and emoji', async () => {
  const exact = '  --style cinematic\n"neon rain" 🌧️  ';
  assert.equal(await resolvePromptInput({ prompt: exact }), exact);
  assert.equal(
    await resolvePromptInput({ 'prompt-file': '/tmp/p.txt' }, { readFileSync: () => exact }),
    exact,
  );
  assert.equal(
    await resolvePromptInput({ prompt: '-' }, { readStdin: async () => exact }),
    exact,
  );
  await assert.rejects(() => resolvePromptInput({ prompt: '' }), /empty/i);
  await assert.rejects(() => resolvePromptInput({ prompt: '   \n\t ' }), /empty/i);
  await assert.rejects(() => resolvePromptInput({}), /missing|required|prompt/i);
  await assert.rejects(() => resolvePromptInput({ prompt: 'a', 'prompt-file': '/tmp/p.txt' }), /mutually exclusive|both/i);
});

test('resolveOutputPaths handles default dir, explicit outputDir, single output, and multi-file output', () => {
  const now = new Date(2026, 11, 1, 19, 5, 9);
  assert.deepEqual(
    resolveOutputPaths({ target: 'image', filenames: ['gen.png'], now, cwd: '/ws' }),
    ['/ws/gemini-web-media-output/20261201-190509-image/gen.png'],
  );
  assert.deepEqual(
    resolveOutputPaths({ target: 'image', outputDir: '/custom/dir', filenames: ['a.png', 'b.png'] }),
    ['/custom/dir/a.png', '/custom/dir/b.png'],
  );
  assert.deepEqual(
    resolveOutputPaths({ target: 'video', output: '/out/clip.mp4', filenames: ['a.mp4'] }),
    ['/out/clip.mp4'],
  );
  assert.deepEqual(
    resolveOutputPaths({ target: 'image', output: '/out/art.png', filenames: ['a.png', 'b.png'] }),
    ['/out/art-1.png', '/out/art-2.png'],
  );
  assert.throws(
    () => resolveOutputPaths({ target: 'image', outputDir: '/d', output: '/f.png', filenames: ['a.png'] }),
    /mutually exclusive|both/i,
  );
});

test('buildResult enforces 10-field contract and forbids ok status with empty or zero-byte files', () => {
  assert.throws(() => buildResult({ status: 'ok', backend: 'playwright', target: 'image', prompt: 'hi', files: [] }), /files/i);
  assert.throws(
    () =>
      buildResult({
        status: 'ok',
        backend: 'playwright',
        target: 'image',
        prompt: 'hi',
        files: [{ path: '/tmp/empty.png', filename: 'empty.png', mimeType: 'image/png', sizeBytes: 0 }],
      }),
    /0-byte/i,
  );
  assert.throws(() => buildResult({ status: 'unknown_status' }), /status/i);

  const okRes = buildResult({
    status: 'ok',
    backend: 'playwright',
    account: 'default',
    target: 'image',
    prompt: 'hi',
    chatUrl: 'https://gemini.google.com/app/abc',
    files: [{ path: '/tmp/a.png', filename: 'a.png', mimeType: 'image/png', sizeBytes: 123 }],
    replyText: 'Here is your image.',
  });
  assert.equal(okRes.status, 'ok');
  assert.equal(okRes.actionRequired, null);
  assert.equal(okRes.error, null);

  const res = buildResult({
    status: 'auth_required',
    backend: 'playwright',
    account: 'default',
    target: 'image',
    prompt: 'hi',
    actionRequired: 'Run auth login',
  });
  assert.deepEqual(Object.keys(res).sort(), [
    'account', 'actionRequired', 'backend', 'chatUrl', 'error', 'files', 'prompt', 'replyText', 'status', 'target',
  ]);

  const authList = buildAuthListResult({
    ready: true,
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    playwrightInstalled: true,
    activeAccount: 'default',
    accounts: [],
  });
  assert.equal(authList.ready, true);
  assert.deepEqual(authList.accounts, []);
});

test('buildResult keeps the 10 fields first and appends attempts only when an attempt was submitted', () => {
  const base = {
    status: 'error',
    backend: 'playwright',
    account: 'default',
    target: 'image',
    prompt: 'hi',
    chatUrl: null,
    files: [],
    replyText: '',
    actionRequired: null,
    error: 'boom',
  };
  const withoutAttempts = buildResult(base);
  assert.deepEqual(Object.keys(withoutAttempts), [
    'status', 'backend', 'account', 'target', 'prompt', 'chatUrl', 'files', 'replyText', 'actionRequired', 'error',
  ]);
  assert.equal(Object.hasOwn(withoutAttempts, 'attempts'), false);
  assert.equal(Object.hasOwn(buildResult({ ...base, attempts: [] }), 'attempts'), false);

  const withAttempts = buildResult({
    ...base,
    attempts: [
      { attempt: 1, status: 'error', chatUrl: 'https://gemini.google.com/app/one', error: 'transient' },
      { attempt: 2, status: 'ok', chatUrl: null, error: null },
    ],
  });
  assert.deepEqual(Object.keys(withAttempts), [
    'status', 'backend', 'account', 'target', 'prompt', 'chatUrl', 'files', 'replyText', 'actionRequired', 'error', 'attempts',
  ]);
  assert.deepEqual(withAttempts.attempts, [
    { attempt: 1, status: 'error', chatUrl: 'https://gemini.google.com/app/one', error: 'transient' },
    { attempt: 2, status: 'ok', chatUrl: null, error: null },
  ]);
  assert.equal(withoutAttempts.status, 'error');
});

test('buildResult rejects status ok when any file has missing, non-finite, or non-object sizeBytes', () => {
  const base = { status: 'ok', backend: 'playwright', target: 'image', prompt: 'hi' };

  assert.throws(
    () => buildResult({ ...base, files: [{ path: '/tmp/a.png', filename: 'a.png' }] }),
    /sizeBytes|positive|invalid/i,
  );
  assert.throws(
    () => buildResult({ ...base, files: [{ path: '/tmp/a.png', sizeBytes: Number.NaN }] }),
    /sizeBytes|positive|invalid/i,
  );
  assert.throws(
    () => buildResult({ ...base, files: [{ path: '/tmp/a.png', sizeBytes: Number.POSITIVE_INFINITY }] }),
    /sizeBytes|positive|invalid/i,
  );
  assert.throws(
    () => buildResult({ ...base, files: [null] }),
    /sizeBytes|positive|invalid/i,
  );
  assert.throws(
    () => buildResult({ ...base, files: ['/tmp/a.png'] }),
    /sizeBytes|positive|invalid/i,
  );
});
