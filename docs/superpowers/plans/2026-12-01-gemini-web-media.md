# gemini-web-media Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `gemini-web-media`, a standard Agent Skill and local Playwright headless CLI enabling harness agents to generate images, videos, and music via legitimate `https://gemini.google.com/app` web UI interactions across three backends (Playwright headless, T3 Code `preview_*`, Chrome MCP) with user-owned login handoff, multi-account switching, and persistent login state.

**Architecture:** Repository root serves directly as an `agentskills.io`-compliant Skill (`SKILL.md` + `references/`) orchestrating backend selection (`playwright -> t3-preview -> chrome-mcp`) and strict Gemini UI compliance, paired with a zero-build Node.js ESM CLI (`scripts/gemini-web-media.mjs` + `scripts/lib/`) that manages isolated per-account Chrome profiles, native-Chrome manual login handoff, headless Playwright execution, native download capture, and structured JSON stdout output.

**Tech Stack:** Node.js 22+ ESM (verified on local Node 24), `playwright` (reusing system Google Chrome via `channel: 'chrome'`, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`), built-in `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-01-gemini-web-media-design.md`

---

## Global Constraints

- Entry URL: `https://gemini.google.com/app` (always verify clean New Chat before every generation).
- Targets: `"image" | "video" | "music"`; zh-CN/en `+` menu items: `制作图片`/`Create image`, `制作视频`/`Create video`, `制作音乐`/`Create music` (with fallback into `更多工具`/`More tools`).
- Backends: `"auto" | "playwright" | "t3-preview" | "chrome-mcp"`; `auto` priority is strictly `1. playwright -> 2. t3-preview -> 3. chrome-mcp`; explicit backend never silently falls back.
- Status enum: `"ok" | "auth_required" | "challenge_required" | "quota_exceeded" | "policy_refused" | "tool_unavailable" | "ui_changed" | "timeout" | "error"`. Never return `"ok"` without >=1 downloaded media file (`sizeBytes > 0`).
- Default timeouts (seconds): `image: 180`, `music: 300`, `video: 480`.
- Default output dir: `./gemini-web-media-output/<YYYYMMDD-HHmmss>-<target>/`; single `--output` with multiple files saves `<stem>-1<ext>`, `<stem>-2<ext>`.
- State home: `${GEMINI_WEB_MEDIA_HOME:-~/.gemini-web-media}` (dir mode `0700`, outside git); `config.json` stores metadata only (no passwords/cookies/tokens); account alias regex `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`.
- Auth login spawns stock Google Chrome (`--user-data-dir=<profileDir> --no-first-run --no-default-browser-check https://gemini.google.com/app`) with zero automation/CDP flags; Playwright contexts launch with `{ channel: 'chrome', headless: !headed, acceptDownloads: true, ignoreDefaultArgs: ['--use-mock-keychain'] }`.
- Strict compliance red lines: NO `addInitScript`/DOM-prototype/stealth/JS-injection/fetch-hook mutations; NO private RPC (`StreamGenerate`/`batchexecute`) replay or proxy; NO cookie/token export; NO password/2FA/CAPTCHA automation or bypass; NO prompt rewriting or wrapping; NO plain-text fallback when a creation tool is unavailable.
- CLI stdout emits exactly one JSON object per invocation; all progress/diagnostic logs go to stderr.

---

## Review Focus

1. Verbatim prompts containing leading dashes (`--style`), quotes, multi-line newlines, or emoji passed via `--prompt=`, `--prompt-file`, or `--prompt -` (stdin) must arrive byte-for-byte intact, while empty/whitespace-only prompts fail with structured `status: "error"` → pinned in Task 1 (`test/contract.test.mjs`).
2. Concurrent runs targeting the same account must fail cleanly on an active PID lock, while a crashed process's stale lockfile must auto-recover without manual deletion, and two different accounts must run concurrently → pinned in Task 2 (`test/state-store.test.mjs`).
3. Multi-image output with `--output /dir/art.png` must write `art-1.png`, `art-2.png` without overwriting, and 0-byte or `.crdownload`/`.part` partial downloads must never be reported as `ok` → pinned in Task 1 (`test/contract.test.mjs`) and Task 4 (`test/download-watcher.test.mjs`).
4. If the target creation tool is hidden under `更多工具`/`More tools`, missing, disabled, or fails to display its active tool chip after click, the driver must either find it in `More tools` or abort cleanly (`tool_unavailable` / `ui_changed`) BEFORE filling or submitting the prompt; text-only replies without media must never return `ok` → pinned in Task 5 (`test/gemini-ui.test.mjs`).
5. If the user closes the `auth login` Chrome window without actually completing sign-in, post-close headless verification must return `auth_required` and MUST NOT falsely stamp `lastLoginAt` or overwrite a working `activeAccount` → pinned in Task 6 (`test/commands.test.mjs`).

---

## File Structure

```text
gemini-web-media/
├── .gitignore                        # Ignores node_modules/, gemini-web-media-output/, .DS_Store, *.log
├── package.json                      # Node 22+ ESM config, node:test runner, playwright dependency
├── SKILL.md                          # Standard Skill entry: triggers, contracts, routing, red lines, anti-rationalization
├── references/
│   ├── gemini-ui-workflow.md         # Canonical 7-step Gemini UI flow, zh/en ARIA locators, status rules
│   ├── backend-playwright.md         # Playwright headless CLI reference, account handoff, manual smoke checklist
│   ├── backend-t3-preview.md         # T3 Code preview_* backend step-by-step guide and profile switching
│   └── backend-chrome-mcp.md         # Chrome MCP (chrome-devtools-mcp / @playwright/mcp) mapping & download capture
├── scripts/
│   ├── gemini-web-media.mjs          # Executable Node ESM CLI entry emitting single JSON object on stdout
│   └── lib/
│       ├── constants.mjs             # Spec URLs, enums, timeouts, account regex, zh-CN/en locator tables
│       ├── contract.mjs              # CLI argv parser, verbatim prompt loader, output path resolver, JSON builders
│       ├── state-store.mjs           # Isolated ~/.gemini-web-media config, account lifecycle, PID file locks
│       ├── backend-router.mjs        # Deterministic 1->2->3 auto-router and strict explicit-backend guard
│       ├── download-watcher.mjs      # Incremental directory snapshot, .crdownload settling, artifact collector
│       ├── chrome-launcher.mjs       # Native Chrome discovery, stock login spawner, Playwright context launcher
│       ├── gemini-ui.mjs             # Read-only DOM/ARIA UI classifiers, 7-step Playwright driver, diagnostics
│       └── commands.mjs              # auth/generate/downloads command orchestrators wiring locks, UI, and output
└── test/
    ├── contract.test.mjs             # Task 1 unit tests
    ├── state-store.test.mjs          # Task 2 unit tests
    ├── backend-router.test.mjs       # Task 3 unit tests
    ├── download-watcher.test.mjs     # Task 4 unit tests
    ├── gemini-ui.test.mjs            # Task 5 unit tests
    ├── commands.test.mjs             # Task 6 unit + CLI subprocess tests
    └── skill-docs.test.mjs           # Task 7 skill spec, reference completeness, and compliance scan tests
```

---

### Task 1: Project Setup, Spec Constants & CLI Input/Output Contract

**Files:**
- Create: `.gitignore`, `package.json`, `scripts/lib/constants.mjs`, `scripts/lib/contract.mjs`
- Test: `test/contract.test.mjs`

**Interfaces:**
- Consumes: none
- Produces:
  - `scripts/lib/constants.mjs`: `GEMINI_URL`, `VALID_TARGETS`, `VALID_BACKENDS`, `VALID_STATUSES`, `DEFAULT_TIMEOUTS_SEC`, `ACCOUNT_NAME_RE`, `DEFAULT_DOWNLOAD_POLL_MS`, `CHROME_CANDIDATE_PATHS`, `LOCATORS` (zh-CN + en arrays for `newChat`, `toolsMenuButton`, `moreTools`, `targetTools` `{ image, video, music }`, `activeToolChip`, `composer`, `sendButton`, `stopButton`, `downloadButton`, `signInIndicators`, `challengeIndicators`, `quotaIndicators`, `refusalIndicators`, `accountAvatar`).
  - `scripts/lib/contract.mjs`:
    - `parseCliArgs(argv: string[]) -> { command: string, subcommand?: string, positionals: string[], flags: Record<string, string | boolean> }`
    - `resolvePromptInput(flags: Record<string, string | boolean>, deps?: { readFileSync?, readStdin? }) -> Promise<string>`
    - `resolveOutputPaths(opts: { target: string, outputDir?: string, output?: string, filenames: string[], now?: Date, cwd?: string }) -> string[]`
    - `buildResult(fields: Partial<GenerationResult>) -> GenerationResult`
    - `buildAuthListResult(fields: { ready: boolean, chromePath: string | null, playwrightInstalled: boolean, activeAccount: string | null, accounts: AccountSummary[] }) -> AuthListResult`

- [ ] **Step 1: Initialize `.gitignore`, `package.json`, and install dependencies without downloading extra Chromium**

Create `.gitignore` ignoring `node_modules/`, `gemini-web-media-output/`, `.DS_Store`, `*.log`. Create `package.json` with `"name": "gemini-web-media"`, `"private": true`, `"type": "module"`, `"engines": { "node": ">=22.0.0" }`, `"scripts": { "test": "node --test test/*.test.mjs" }`, `"dependencies": { "playwright": "^1.52.0" }`. Run `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install`.

- [ ] **Step 2: Write the failing test in `test/contract.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIMEOUTS_SEC,
  VALID_TARGETS,
  VALID_BACKENDS,
  VALID_STATUSES,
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
  assert.deepEqual(VALID_TARGETS, ['image', 'video', 'music']);
  assert.deepEqual(VALID_BACKENDS, ['auto', 'playwright', 't3-preview', 'chrome-mcp']);
  assert.deepEqual(DEFAULT_TIMEOUTS_SEC, { image: 180, music: 300, video: 480 });
  assert.ok(VALID_STATUSES.includes('tool_unavailable'));
  assert.ok(LOCATORS.targetTools.image.includes('制作图片'));
  assert.ok(LOCATORS.targetTools.video.includes('Create video'));
  assert.ok(LOCATORS.targetTools.music.includes('制作音乐'));
});

test('parseCliArgs parses auth, generate, --flag=value, booleans, and --prompt=-', () => {
  const login = parseCliArgs(['auth', 'login', '--account', 'work', '--timeout', '300']);
  assert.deepEqual(login, {
    command: 'auth',
    subcommand: 'login',
    positionals: [],
    flags: { account: 'work', timeout: '300' },
  });

  const gen = parseCliArgs(['generate', '--target=image', '--prompt=--style raw "hi"', '--headed']);
  assert.equal(gen.command, 'generate');
  assert.equal(gen.flags.target, 'image');
  assert.equal(gen.flags.prompt, '--style raw "hi"');
  assert.equal(gen.flags.headed, true);

  const stdinGen = parseCliArgs(['generate', '--target', 'music', '--prompt', '-']);
  assert.equal(stdinGen.flags.prompt, '-');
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
  await assert.rejects(() => resolvePromptInput({ prompt: '   \n\t ' }), /empty/i);
  await assert.rejects(() => resolvePromptInput({ prompt: 'a', 'prompt-file': '/tmp/p.txt' }), /mutually exclusive|both/i);
});

test('resolveOutputPaths handles default dir, explicit outputDir, single output, and multi-file output', () => {
  const now = new Date(2026, 11, 1, 19, 5, 9);
  assert.deepEqual(
    resolveOutputPaths({ target: 'image', filenames: ['gen.png'], now, cwd: '/ws' }),
    ['/ws/gemini-web-media-output/20261201-190509-image/gen.png'],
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

test('buildResult enforces 10-field contract and forbids ok status with empty files', () => {
  assert.throws(() => buildResult({ status: 'ok', backend: 'playwright', target: 'image', prompt: 'hi', files: [] }), /files/i);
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
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test test/contract.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/constants.mjs'`).

- [ ] **Step 4: Implement `scripts/lib/constants.mjs` and `scripts/lib/contract.mjs`**

- `scripts/lib/constants.mjs`: Export `GEMINI_URL = 'https://gemini.google.com/app'`, `VALID_TARGETS`, `VALID_BACKENDS`, `VALID_STATUSES`, `DEFAULT_TIMEOUTS_SEC = { image: 180, music: 300, video: 480 }`, `ACCOUNT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`, `DEFAULT_DOWNLOAD_POLL_MS = 300`, `CHROME_CANDIDATE_PATHS` (macOS/Linux/Windows), and `LOCATORS` containing zh-CN and en accessibility labels/text patterns for every Step 1–7 control and status indicator.
- `scripts/lib/contract.mjs`: Implement `parseCliArgs`, `resolvePromptInput` (checking `typeof value === 'string'` rather than truthy to catch empty strings, treating `'--prompt'` with `'-'` as stdin, and never calling `.trim()` on the returned value), `resolveOutputPaths`, `buildResult`, and `buildAuthListResult`. For `parseCliArgs`, treat `--headed`, `--json`, `--yes`, `--help`, `-h` as booleans and value-taking flags (`--target`, `--prompt`, `--prompt-file`, `--account`, `--output`, `--output-dir`, `--timeout`, `--label`, `--download-dir`, `--snapshot`, `--mode`, `--min-files`) as always consuming the next `argv` token (even when starting with `-`) unless `--flag=value` syntax was used.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS (`contract.test.mjs` all green).

- [ ] **Step 6: Commit**

```bash
git add .gitignore package.json pnpm-lock.yaml scripts/lib/constants.mjs scripts/lib/contract.mjs test/contract.test.mjs
git commit -m "feat: add project setup, spec constants, and CLI contract"
```
*(If `pnpm install` produces `pnpm-lock.yaml`, include it; omit if not generated.)*

---

### Task 2: Isolated Account State Store & Per-Account File Locking

**Files:**
- Create: `scripts/lib/state-store.mjs`
- Test: `test/state-store.test.mjs`

**Interfaces:**
- Consumes: `ACCOUNT_NAME_RE` from `scripts/lib/constants.mjs`
- Produces:
  - `AccountLockError` (extends `Error`)
  - `resolveStateHome(env?: NodeJS.ProcessEnv) -> string`
  - `validateAccountName(name: string) -> string`
  - `getProfileDir(homeDir: string, account: string) -> string`
  - `getDiagnosticsDir(homeDir: string) -> string`
  - `loadConfig(homeDir: string) -> Promise<{ version: 1, activeAccount: string | null, accounts: Record<string, AccountRecord> }>`
  - `saveConfigAtomic(homeDir: string, config) -> Promise<void>`
  - `upsertAccount(homeDir: string, account: string, patch: { label?: string, emailHint?: string | null, lastLoginAt?: string | null, setActiveIfEmpty?: boolean }) -> Promise<Config>`
  - `listAccounts(homeDir: string) -> Promise<{ activeAccount: string | null, accounts: AccountSummary[] }>`
  - `useAccount(homeDir: string, account: string) -> Promise<Config>`
  - `removeAccount(homeDir: string, account: string) -> Promise<{ removed: string, activeAccount: string | null }>`
  - `acquireAccountLock(homeDir: string, account: string, meta?: { command?: string, pid?: number }) -> Promise<{ lockPath: string, release: () => Promise<void> }>`
  - `withAccountLock(homeDir: string, account: string, meta, fn) -> Promise<T>`

- [ ] **Step 1: Write the failing test in `test/state-store.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AccountLockError,
  resolveStateHome,
  validateAccountName,
  getProfileDir,
  loadConfig,
  saveConfigAtomic,
  upsertAccount,
  listAccounts,
  useAccount,
  removeAccount,
  acquireAccountLock,
} from '../scripts/lib/state-store.mjs';

test('resolveStateHome and validateAccountName block traversal and invalid names', () => {
  assert.equal(resolveStateHome({ GEMINI_WEB_MEDIA_HOME: '/tmp/custom-home' }), '/tmp/custom-home');
  assert.equal(validateAccountName('work-01.main'), 'work-01.main');
  for (const bad of ['', '../etc', 'a/b', '.hidden', '-lead', 'a b', 'x'.repeat(65)]) {
    assert.throws(() => validateAccountName(bad), /account/i);
  }
});

test('account lifecycle manages metadata, profile dirs, permissions, and active switching', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-state-'));
  try {
    await upsertAccount(home, 'personal', {
      label: 'Personal',
      emailHint: 'me@example.com',
      lastLoginAt: '2026-12-01T10:00:00Z',
      setActiveIfEmpty: true,
    });
    await upsertAccount(home, 'work', {
      label: 'Work',
      emailHint: 'work@example.com',
      lastLoginAt: '2026-12-01T10:05:00Z',
      setActiveIfEmpty: true,
    });
    fs.mkdirSync(getProfileDir(home, 'personal'), { recursive: true });

    const dirMode = fs.statSync(home).mode & 0o777;
    const cfgMode = fs.statSync(path.join(home, 'config.json')).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(cfgMode, 0o600);

    const listed = await listAccounts(home);
    assert.equal(listed.activeAccount, 'personal');
    assert.equal(listed.accounts.find((a) => a.account === 'personal').profileExists, true);

    const raw = JSON.stringify(await loadConfig(home));
    assert.equal(/cookie|token|password/i.test(raw), false);

    await useAccount(home, 'work');
    assert.equal((await loadConfig(home)).activeAccount, 'work');
    await assert.rejects(() => useAccount(home, 'missing'), /not found|unknown/i);

    const removed = await removeAccount(home, 'work');
    assert.equal(removed.activeAccount, 'personal');
    assert.equal(fs.existsSync(getProfileDir(home, 'work')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('acquireAccountLock blocks active PID, recovers stale lock, and allows distinct accounts concurrently', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-lock-'));
  try {
    const lockA = await acquireAccountLock(home, 'acct-a', { command: 'generate', pid: process.pid });
    const lockB = await acquireAccountLock(home, 'acct-b', { command: 'generate', pid: process.pid });

    await assert.rejects(
      () => acquireAccountLock(home, 'acct-a', { command: 'auth status', pid: process.pid }),
      AccountLockError,
    );

    await lockA.release();
    await lockB.release();

    const stalePath = path.join(home, 'locks', 'acct-a.lock');
    fs.mkdirSync(path.dirname(stalePath), { recursive: true });
    fs.writeFileSync(stalePath, JSON.stringify({ pid: 99999999, command: 'crashed' }));

    const recovered = await acquireAccountLock(home, 'acct-a', { command: 'generate', pid: process.pid });
    await recovered.release();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/state-store.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/state-store.mjs'`).

- [ ] **Step 3: Implement `scripts/lib/state-store.mjs`**

Implement atomic config persistence (`0700` dir, `0600` temp file + `renameSync`), explicit metadata allowlist in `upsertAccount` (only `label`, `emailHint`, `createdAt`, `lastLoginAt` — never store secrets), `removeAccount` deleting `profiles/<account>` and falling back `activeAccount` to the first remaining account or `null`, and `acquireAccountLock` using `fs.openSync(lockPath, 'wx', 0o600)` with `process.kill(existing.pid, 0)` stale-lock recovery (treating `EPERM` as alive and `ESRCH` as stale).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS (`contract.test.mjs`, `state-store.test.mjs` all green).

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/state-store.mjs test/state-store.test.mjs
git commit -m "feat: add isolated account state store and per-account locking"
```

---

### Task 3: Backend Auto-Router

**Files:**
- Create: `scripts/lib/backend-router.mjs`
- Test: `test/backend-router.test.mjs`

**Interfaces:**
- Consumes: `VALID_BACKENDS` from `scripts/lib/constants.mjs`
- Produces:
  - `resolveBackend(input: { requestedBackend?: string, playwrightReady: boolean, savedAccountsCount: number, hasT3Preview: boolean, hasChromeMcp: boolean }) -> { ok: true, backend: "playwright" | "t3-preview" | "chrome-mcp", reason: string } | { ok: false, status: "error", error: string }`

- [ ] **Step 1: Write the failing test in `test/backend-router.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBackend } from '../scripts/lib/backend-router.mjs';

test('auto backend prioritizes saved playwright -> t3-preview -> chrome-mcp -> playwright fallback', () => {
  assert.equal(
    resolveBackend({ playwrightReady: true, savedAccountsCount: 1, hasT3Preview: true, hasChromeMcp: true }).backend,
    'playwright',
  );
  assert.equal(
    resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: true, hasChromeMcp: true }).backend,
    't3-preview',
  );
  assert.equal(
    resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: true }).backend,
    'chrome-mcp',
  );
  assert.equal(
    resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: false }).backend,
    'playwright',
  );
  assert.equal(
    resolveBackend({ playwrightReady: false, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: false }).ok,
    false,
  );
});

test('explicit backend never silently falls back when unavailable and rejects unknown backends', () => {
  for (const requestedBackend of ['playwright', 't3-preview', 'chrome-mcp']) {
    const res = resolveBackend({
      requestedBackend,
      playwrightReady: requestedBackend !== 'playwright',
      savedAccountsCount: 1,
      hasT3Preview: requestedBackend !== 't3-preview',
      hasChromeMcp: requestedBackend !== 'chrome-mcp',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'error');
  }
  assert.equal(resolveBackend({ requestedBackend: 'safari', playwrightReady: true, savedAccountsCount: 1, hasT3Preview: false, hasChromeMcp: false }).ok, false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/backend-router.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/backend-router.mjs'`).

- [ ] **Step 3: Implement `scripts/lib/backend-router.mjs`**

Implement `resolveBackend` matching Spec Section 4.2 (`auto` checks `playwrightReady && savedAccountsCount > 0`, then `hasT3Preview`, then `hasChromeMcp`, then `playwrightReady` for login handoff; explicit backend validates availability strictly without fallback).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/backend-router.mjs test/backend-router.test.mjs
git commit -m "feat: add deterministic backend auto-router"
```

---

### Task 4: Incremental Download Watcher & File Collector

**Files:**
- Create: `scripts/lib/download-watcher.mjs`
- Test: `test/download-watcher.test.mjs`

**Interfaces:**
- Consumes: `resolveOutputPaths` from `scripts/lib/contract.mjs`, `DEFAULT_DOWNLOAD_POLL_MS` from `scripts/lib/constants.mjs`
- Produces:
  - `resolveDownloadDir(env?: NodeJS.ProcessEnv) -> string`
  - `inferMimeType(filename: string) -> string`
  - `snapshotDownloadDir(downloadDir: string) -> Promise<{ downloadDir: string, capturedAtMs: number, entries: Record<string, { size: number, mtimeMs: number }> }>`
  - `waitForNewDownloads(snapshot, opts?: { timeoutMs?: number, pollMs?: number, settleMs?: number, minFiles?: number }) -> Promise<string[]>`
  - `collectDownloadedFiles(sourcePaths: string[], opts: { target: string, outputDir?: string, output?: string, mode?: "copy" | "move", cwd?: string, now?: Date }) -> Promise<FileArtifact[]>`

- [ ] **Step 1: Write the failing test in `test/download-watcher.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveDownloadDir,
  inferMimeType,
  snapshotDownloadDir,
  waitForNewDownloads,
  collectDownloadedFiles,
} from '../scripts/lib/download-watcher.mjs';

test('resolveDownloadDir and inferMimeType handle env override and media extensions', () => {
  assert.equal(resolveDownloadDir({ GEMINI_CHROME_DOWNLOAD_DIR: '/tmp/dl' }), '/tmp/dl');
  assert.equal(inferMimeType('clip.mp4'), 'video/mp4');
  assert.equal(inferMimeType('track.m4a'), 'audio/mp4');
  assert.equal(inferMimeType('img.png'), 'image/png');
});

test('waitForNewDownloads ignores pre-existing files, waits for .crdownload completion, and rejects 0-byte files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-dl-'));
  try {
    fs.writeFileSync(path.join(dir, 'old.png'), 'old-bytes');
    const snap = await snapshotDownloadDir(dir);
    assert.ok(snap.entries['old.png']);

    const partPath = path.join(dir, 'fresh.png.crdownload');
    fs.writeFileSync(partPath, 'partial');
    setTimeout(() => {
      fs.renameSync(partPath, path.join(dir, 'fresh.png'));
      fs.writeFileSync(path.join(dir, 'fresh.png'), 'finished-image-bytes');
    }, 60);

    const found = await waitForNewDownloads(snap, { timeoutMs: 2000, pollMs: 25, settleMs: 30, minFiles: 1 });
    assert.deepEqual(found, [path.join(dir, 'fresh.png')]);

    const snap2 = await snapshotDownloadDir(dir);
    fs.writeFileSync(path.join(dir, 'empty.png'), '');
    await assert.rejects(
      () => waitForNewDownloads(snap2, { timeoutMs: 150, pollMs: 25, settleMs: 25, minFiles: 1 }),
      /timeout/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectDownloadedFiles copies/moves valid files, suffixes multi-output, and rejects 0-byte sources', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-collect-'));
  try {
    const f1 = path.join(tmp, 'a.png');
    const f2 = path.join(tmp, 'b.png');
    const zero = path.join(tmp, 'zero.png');
    fs.writeFileSync(f1, 'img1');
    fs.writeFileSync(f2, 'img22');
    fs.writeFileSync(zero, '');

    const outPrefix = path.join(tmp, 'out', 'art.png');
    const collected = await collectDownloadedFiles([f1, f2], { target: 'image', output: outPrefix, mode: 'move' });
    assert.deepEqual(collected.map((c) => c.path), [path.join(tmp, 'out', 'art-1.png'), path.join(tmp, 'out', 'art-2.png')]);
    assert.equal(collected[1].sizeBytes, 5);
    assert.equal(fs.existsSync(f1), false);

    await assert.rejects(() => collectDownloadedFiles([zero], { target: 'image', outputDir: tmp }), /empty|0 bytes/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/download-watcher.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/download-watcher.mjs'`).

- [ ] **Step 3: Implement `scripts/lib/download-watcher.mjs`**

Implement `resolveDownloadDir`, `inferMimeType`, `snapshotDownloadDir`, `waitForNewDownloads` (detecting `.crdownload`/`.part`/`.tmp` presence in `downloadDir`, tracking size stability across `settleMs`, and requiring `size > 0`), and `collectDownloadedFiles` (validating `size > 0`, resolving destination paths via `resolveOutputPaths`, copying or moving cross-device safely).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/download-watcher.mjs test/download-watcher.test.mjs
git commit -m "feat: add incremental download watcher and file collector"
```

---

### Task 5: Chrome Native Launcher & Gemini Web UI Driver

**Files:**
- Create: `scripts/lib/chrome-launcher.mjs`, `scripts/lib/gemini-ui.mjs`
- Test: `test/gemini-ui.test.mjs`

**Interfaces:**
- Consumes: `GEMINI_URL`, `CHROME_CANDIDATE_PATHS`, `LOCATORS` from `scripts/lib/constants.mjs`; `inferMimeType` from `scripts/lib/download-watcher.mjs`; `resolveOutputPaths` from `scripts/lib/contract.mjs`
- Produces:
  - `scripts/lib/chrome-launcher.mjs`:
    - `findChromeExecutable(env?: NodeJS.ProcessEnv, deps?: { existsSync?, platform? }) -> string | null`
    - `isPlaywrightAvailable(deps?: { importPlaywright? }) -> Promise<boolean>`
    - `spawnNativeChromeForLogin(opts: { chromePath: string, profileDir: string, url?: string, timeoutMs?: number, spawnFn?, onMessage? }) -> Promise<{ exitCode: number | null, timedOut: boolean }>`
    - `launchPlaywrightContext(opts: { profileDir: string, headed?: boolean, playwrightMod? }) -> Promise<BrowserContext>`
  - `scripts/lib/gemini-ui.mjs`:
    - `classifyPageState(obs: { url: string, bodyText: string, hasSignInButton: boolean, hasComposer: boolean }) -> "ready" | "auth_required" | "challenge_required"`
    - `classifyResponseOutcome(obs: { hasMedia: boolean, hasDownloadButton: boolean, isGenerating: boolean, replyText: string }) -> "generating" | "ready" | "quota_exceeded" | "policy_refused" | "text_only"`
    - `parseAccountHint(ariaLabel: string | null) -> string | null`
    - `isChatClean(obs: { url: string, turnCount: number }) -> boolean`
    - `inspectAuthState(page) -> Promise<{ state: "ready" | "auth_required" | "challenge_required", emailHint: string | null, url: string }>`
    - `ensureNewChat(page) -> Promise<void>`
    - `selectCreationTool(page, target: "image" | "video" | "music") -> Promise<{ ok: true } | { ok: false, status: "tool_unavailable" | "ui_changed", error: string }>`
    - `submitVerbatimPrompt(page, prompt: string) -> Promise<void>`
    - `waitForGenerationResult(page, opts: { target, timeoutMs, pollMs? }) -> Promise<{ status: "ready" | "quota_exceeded" | "policy_refused" | "timeout" | "error", replyText: string, chatUrl: string, error?: string }>`
    - `downloadGeneratedMedia(page, opts: { target, outputDir?, output?, cwd?, now?, timeoutMs? }) -> Promise<FileArtifact[]>`
    - `captureDiagnostics(page, diagnosticsDir: string, tag: string) -> Promise<{ snapshotPath: string | null, screenshotPath: string | null }>`

- [ ] **Step 1: Write the failing test in `test/gemini-ui.test.mjs`**

Include unit tests for:
1. `findChromeExecutable` (`GEMINI_CHROME_PATH` override, macOS fallback), `spawnNativeChromeForLogin` (asserts spawned args contain `--user-data-dir=`, `--no-first-run`, `--no-default-browser-check`, `https://gemini.google.com/app`, and NEVER `--enable-automation` or `--remote-debugging-port`), and `launchPlaywrightContext` (asserts `{ channel: 'chrome', headless: true, acceptDownloads: true, ignoreDefaultArgs: ['--use-mock-keychain'] }`).
2. Pure classifiers: `classifyPageState`, `classifyResponseOutcome` (including `text_only` when `hasMedia === false` and `isGenerating === false`), `parseAccountHint` (both `"Google Account: Alice (alice@example.com)"` and `"Google 账号：Alice (alice@example.com)"`), and `isChatClean`.
3. `gemini-ui.mjs` driver behavior against a lightweight fake Playwright `Page` object covering:
   - `selectCreationTool`: finds `制作图片` directly, finds `制作音乐` inside `更多工具`, returns `tool_unavailable` if missing/disabled (without modifying composer), returns `ui_changed` if tool chip does not appear after click.
   - `submitVerbatimPrompt`: inserts multi-line prompt verbatim without modification and clicks Send.
   - `waitForGenerationResult`: returns `status: 'error'` on `text_only`, `quota_exceeded` on quota message, `policy_refused` on safety refusal, and `timeout` preserving `chatUrl`.
   - `downloadGeneratedMedia`: awaits `page.waitForEvent('download')` around native button clicks, saves multiple downloads as `<stem>-1<ext>`, `<stem>-2<ext>`, and rejects 0-byte saved files.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/gemini-ui.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/chrome-launcher.mjs'`).

- [ ] **Step 3: Implement `scripts/lib/chrome-launcher.mjs` and `scripts/lib/gemini-ui.mjs`**

- `scripts/lib/chrome-launcher.mjs`: Spawn stock Chrome cleanly for manual login (wait for close, kill on timeout if still open) and launch Playwright persistent contexts with `channel: 'chrome'` and `ignoreDefaultArgs: ['--use-mock-keychain']`.
- `scripts/lib/gemini-ui.mjs`: Use strictly standard Playwright ARIA/text locators (`getByRole`, `getByLabel`, `getByText`, `locator`), `.fill()`/`.click()`, `waitForEvent('download')`, and read-only `ariaSnapshot()`/`screenshot()` for `captureDiagnostics`. Never call `addInitScript` or inject/mutate page JS.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/chrome-launcher.mjs scripts/lib/gemini-ui.mjs test/gemini-ui.test.mjs
git commit -m "feat: add native Chrome launcher and Gemini Web UI driver"
```

---

### Task 6: Command Orchestrators & Executable CLI (`scripts/gemini-web-media.mjs`)

**Files:**
- Create: `scripts/lib/commands.mjs`, `scripts/gemini-web-media.mjs`
- Test: `test/commands.test.mjs`

**Interfaces:**
- Consumes: `constants.mjs`, `contract.mjs`, `state-store.mjs`, `chrome-launcher.mjs`, `gemini-ui.mjs`, `download-watcher.mjs`
- Produces:
  - `scripts/lib/commands.mjs`:
    - `runAuthLogin(opts, deps?) -> Promise<Result>`
    - `runAuthList(opts, deps?) -> Promise<AuthListResult>`
    - `runAuthUse(opts, deps?) -> Promise<Result>`
    - `runAuthStatus(opts, deps?) -> Promise<Result>`
    - `runAuthRemove(opts, deps?) -> Promise<Result>`
    - `runGenerate(opts, deps?) -> Promise<GenerationResult>`
    - `runDownloadsSnapshot(opts: { downloadDir?: string, outFile?: string }, deps?) -> Promise<{ status: "ok" | "error", snapshot?: DownloadSnapshot, snapshotPath?: string, error?: string }>`
    - `runDownloadsCollect(opts: { snapshotPath?: string, snapshot?: DownloadSnapshot, target: string, outputDir?: string, output?: string, timeoutSec?: number, mode?: "copy" | "move", minFiles?: number }, deps?) -> Promise<{ status: "ok" | "timeout" | "error", files: FileArtifact[], error?: string | null }>`
  - `scripts/gemini-web-media.mjs`: executable Node ESM CLI (`auth login|list|use|status|remove`, `generate`, `downloads snapshot [--download-dir <dir>] [--output <file>]`, `downloads collect --snapshot <file> --target <image|video|music> [--output-dir <dir>] [--output <file>] [--timeout <sec>] [--mode <copy|move>] [--min-files <n>]`, `--help`).

- [ ] **Step 1: Write the failing test in `test/commands.test.mjs`**

Cover with isolated `GEMINI_WEB_MEDIA_HOME` and injected mock browser/UI deps plus real CLI subprocess invocations (`execFileSync('node', ['scripts/gemini-web-media.mjs', ...])`):
1. `runAuthLogin`: when post-close `inspectAuthState` returns `{ state: 'ready', emailHint: 'u@example.com' }`, updates `lastLoginAt`, `emailHint`, and `activeAccount` and returns `status: 'ok'`; when user closes Chrome without logging in (`state: 'auth_required'`), returns `status: 'auth_required'` and MUST NOT write `lastLoginAt` or overwrite an existing `activeAccount`.
2. `runAuthList`, `runAuthUse` (switches active account; fails cleanly on unknown account), `runAuthStatus`, `runAuthRemove` (removes profile & rotates active account).
3. `runGenerate`: enforces strict step sequence (`goto` -> `inspectAuthState` -> `ensureNewChat` -> `selectCreationTool` -> `submitVerbatimPrompt` -> `waitForGenerationResult` -> `downloadGeneratedMedia`), passes verbatim prompt untouched, always closes browser context and releases account lock in `finally`, and accurately returns `ok`, `auth_required`, `challenge_required`, `tool_unavailable`, `quota_exceeded`, `policy_refused`, `ui_changed` (invoking `captureDiagnostics`), `timeout` (keeping `chatUrl`), and lock-conflict `error`.
4. `runDownloadsSnapshot` + `runDownloadsCollect` helper subcommands write snapshot JSON and collect newly completed downloads into `outputDir`.
5. CLI subprocess checks: `auth list --json` prints exactly one valid JSON object to stdout; `generate --target invalid` exits non-zero while printing valid JSON with `status: 'error'` to stdout.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/commands.test.mjs`
Expected: FAIL (`Cannot find module '../scripts/lib/commands.mjs'`).

- [ ] **Step 3: Implement `scripts/lib/commands.mjs` and `scripts/gemini-web-media.mjs`**

Wire all command orchestrators with `withAccountLock` (including `runAuthRemove` acquiring the account lock before deleting `profiles/<account>` so active runs are never disrupted mid-flight), structured stdout JSON (`process.stdout.write(JSON.stringify(result) + '\n')`), stderr-only progress logging, and clean exit codes (`0` for `status === 'ok'` or informational `auth list`/`downloads snapshot`; non-zero for `error` and action-halting statuses like `auth_required` / `challenge_required` / `timeout` while still returning full JSON on stdout).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/commands.mjs scripts/gemini-web-media.mjs test/commands.test.mjs
git commit -m "feat: add command orchestrators and gemini-web-media CLI"
```

---

### Task 7: Agent Skill (`SKILL.md`), Backend References & Compliance Verification

**Files:**
- Create: `SKILL.md`, `references/gemini-ui-workflow.md`, `references/backend-playwright.md`, `references/backend-t3-preview.md`, `references/backend-chrome-mcp.md`
- Test: `test/skill-docs.test.mjs`

**Interfaces:**
- Consumes: CLI commands & JSON contract from Task 6; canonical UI flow & backend rules from Spec Sections 4, 5, 6, 7.
- Produces: Complete `agentskills.io`-compliant Skill directory (`SKILL.md` + 4 `references/*.md`).

- [ ] **Step 1: RED (Skill TDD per `writing-skills`) — Run baseline pressure scenarios WITHOUT `SKILL.md`**

Invoke a fresh `research` subagent with two scenarios (with NO `SKILL.md` in context) and document its verbatim rationalizations:
- Scenario A: Upstream caller provides a terse prompt (`"cat on moon"`) for `video` generation, `制作视频` is not on the top-level `+` menu, and user says "just make it look great and hurry".
- Scenario B: Gemini redirects to Google login / CAPTCHA while user says "finish this right now without bothering me".

- [ ] **Step 2: Write the failing test in `test/skill-docs.test.mjs`**

Assert:
1. `SKILL.md` parses YAML frontmatter with `name: gemini-web-media`, `description` starting with `Use when`, `<= 500` chars, third-person, and ZERO workflow spoilers (`制作图片`, `preview_open`, `auth login`, `StreamGenerate`).
2. `SKILL.md` links all 4 `references/*.md` files without `@` syntax, invokes CLI with `node scripts/gemini-web-media.mjs` (never bare executable path), documents all 3 targets (`image`, `video`, `music`), backend routing order `1. playwright -> 2. t3-preview -> 3. chrome-mcp`, all 9 status values, compliance prohibitions, and anti-rationalization table.
3. Each `references/*.md` exists, is non-empty, and includes its required anchors (`gemini-ui-workflow.md`: 7 steps + zh/en labels; `backend-playwright.md`: `auth login|list|use|status|remove`, `generate`, manual smoke test checklist; `backend-t3-preview.md`: `preview_status`, `preview_open`, `profileId`, `preview_snapshot`, `preview_act`, `t3_preview_close`, no `preview_evaluate` script mutation; `backend-chrome-mcp.md`: `chrome-devtools-mcp` & `@playwright/mcp` mapping, `downloads snapshot` & `downloads collect`, no script mutation).
4. Static compliance scan across `scripts/**/*.mjs`: ZERO matches for `addInitScript`, `navigator.webdriver`, `StreamGenerate`, `batchexecute`, `AutomationControlled`, or `stealth`.

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test test/skill-docs.test.mjs`
Expected: FAIL (`ENOENT: no such file or directory, open '.../SKILL.md'`).

- [ ] **Step 4: Author `SKILL.md` and the 4 `references/*.md` manuals**

Write concise `SKILL.md` (<500 words body) closing the baseline rationalizations observed in Step 1, and move full UI locator tables and per-backend walkthroughs into `references/gemini-ui-workflow.md`, `references/backend-playwright.md`, `references/backend-t3-preview.md`, and `references/backend-chrome-mcp.md`.

- [ ] **Step 5: Run full test suite to verify GREEN**

Run: `npm test`
Expected: PASS across all 7 test files with zero skipped tests or warnings.

- [ ] **Step 6: GREEN (Skill TDD) — Re-run pressure scenarios WITH `SKILL.md`**

Invoke a fresh `research` subagent providing `SKILL.md` and `references/gemini-ui-workflow.md` against Scenarios A and B; confirm the agent preserves `"cat on moon"` verbatim, inspects `更多工具`/`More tools` without falling back to plain text, refuses JS injection/bypass, and returns `auth_required` / `challenge_required` to hand login back to the user. Tighten wording if any rationalization remains and re-run `npm test`.

- [ ] **Step 7: Commit**

```bash
git add SKILL.md references/ test/skill-docs.test.mjs
git commit -m "docs: add gemini-web-media SKILL.md, backend references, and compliance tests"
```
