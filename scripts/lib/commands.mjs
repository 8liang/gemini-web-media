import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_TIMEOUTS_SEC,
  GEMINI_URL,
  VALID_STATUSES,
  VALID_TARGETS,
} from './constants.mjs';
import {
  buildAuthListResult,
  buildResult,
  resolvePromptInput,
} from './contract.mjs';
import {
  findChromeExecutable,
  isPlaywrightAvailable,
  isProfileInUse,
  launchPlaywrightContext,
  readProcessCommandLine,
  spawnNativeChromeForLogin,
} from './chrome-launcher.mjs';
import {
  createCdpDownloadSession,
  resolveCdpAttachTarget,
  withAttachedPage,
  withCdpBrowser,
} from './cdp-session.mjs';
import { verifyCdpProfile } from './cdp-endpoint.mjs';
import { diagnoseProfileInUse } from './profile-diagnosis.mjs';
import {
  collectDownloadedFiles,
  resolveDownloadDir,
  snapshotDownloadDir,
  waitForNewDownloads,
} from './download-watcher.mjs';
import {
  captureDiagnostics,
  downloadGeneratedMedia,
  ensureNewChat,
  inspectAuthState,
  selectCreationTool,
  submitVerbatimPrompt,
  waitForGenerationResult,
} from './gemini-ui.mjs';
import { verifyMediaFile } from './media-verify.mjs';
import {
  getDiagnosticsDir,
  getProfileDir,
  listAccounts,
  loadConfig,
  removeAccount,
  resolveStateHome,
  upsertAccount,
  useAccount,
  validateAccountName,
  withAccountLock,
} from './state-store.mjs';

const DEFAULT_LOGIN_TIMEOUT_SEC = 600;
const DEFAULT_COLLECT_TIMEOUT_SEC = 60;
const DEFAULT_CHAT_URL_GRACE_MS = 3000;
const CHAT_PATH_RE = /^\/(?:u\/(\d+)\/)?app\/([A-Za-z0-9_-]+)\/?$/;
const PROFILE_IN_USE_RE = /ProcessSingleton|SingletonLock|profile is already in use/i;

function defaultLog(message) {
  process.stderr.write(`${message}\n`);
}

export function isProfileInUseError(message) {
  return PROFILE_IN_USE_RE.test(String(message ?? ''));
}

function getEnv(opts, deps) {
  return opts?.env ?? deps?.env ?? process.env;
}

function getHomeDir(opts, deps) {
  if (typeof opts?.homeDir === 'string' && opts.homeDir.length > 0) {
    return opts.homeDir;
  }
  return (deps?.resolveStateHome ?? resolveStateHome)(getEnv(opts, deps));
}

function parsePositiveNumber(raw, label) {
  const str = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  const num = Number(str);
  if (str.length === 0 || !Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid ${label}: ${raw}; expected a positive number`);
  }
  return num;
}

function parsePositiveInt(raw, label) {
  const str = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  const num = Number(str);
  if (str.length === 0 || !Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid ${label}: ${raw}; expected a positive integer`);
  }
  return num;
}

function resolveTimeoutMs(opts, defaultSec) {
  if (opts?.timeoutMs !== undefined) {
    return parsePositiveNumber(opts.timeoutMs, 'timeoutMs');
  }
  const rawSec = opts?.timeoutSec ?? opts?.timeout;
  if (rawSec !== undefined) {
    return parsePositiveNumber(rawSec, 'timeout') * 1000;
  }
  return defaultSec * 1000;
}

function safePageUrl(page) {
  try {
    const url = typeof page?.url === 'function' ? page.url() : '';
    return typeof url === 'string' && url.length > 0 ? url : null;
  } catch {
    return null;
  }
}

async function checkPlaywrightAndChrome(env, deps, { requireChromeForLauncher = false } = {}) {
  const checkChrome =
    !deps?.launchPlaywrightContext ||
    Boolean(deps?.findChromeExecutable) ||
    (requireChromeForLauncher && !deps?.spawnNativeChromeForLogin);
  let chromePath = null;
  if (checkChrome) {
    chromePath = (deps?.findChromeExecutable ?? findChromeExecutable)(env);
    if (!chromePath) {
      return {
        ok: false,
        chromePath: null,
        error: 'Google Chrome executable not found.',
        actionRequired: 'Install Google Chrome or set GEMINI_CHROME_PATH to a valid Chrome binary.',
      };
    }
  }

  const checkPw = !deps?.launchPlaywrightContext || Boolean(deps?.isPlaywrightAvailable);
  if (checkPw) {
    const pwReady = await (deps?.isPlaywrightAvailable ?? isPlaywrightAvailable)();
    if (!pwReady) {
      return {
        ok: false,
        chromePath,
        error: 'Playwright Chromium launcher is not available.',
        actionRequired: 'Install dependencies with npm install in the skill directory.',
      };
    }
  }

  return { ok: true, chromePath };
}

async function withPlaywrightPage(deps, launchOpts, fn) {
  const launch = deps?.launchPlaywrightContext ?? launchPlaywrightContext;
  const context = await launch(launchOpts);
  try {
    const pages = typeof context?.pages === 'function' ? context.pages() : [];
    const page = pages[0] ?? (await context.newPage());
    return await fn(page, context);
  } finally {
    if (context && typeof context.close === 'function') {
      try {
        await context.close();
      } catch {
        // Preserve primary error/result and ensure account lock still releases.
      }
    }
  }
}

async function captureDiagnosticsSafely(deps, page, diagnosticsDir, tag) {
  try {
    const capture = deps?.captureDiagnostics ?? captureDiagnostics;
    return await capture(page, diagnosticsDir, tag);
  } catch {
    return { snapshotPath: null, screenshotPath: null };
  }
}

async function resolveAccountFromConfig(opts, homeDir, deps, fallback = 'default') {
  if (opts?.account !== undefined) {
    return validateAccountName(opts.account);
  }
  const load = deps?.loadConfig ?? loadConfig;
  const config = await load(homeDir);
  return validateAccountName(config?.activeAccount ?? fallback);
}

/**
 * Open stock Chrome for manual Google sign-in, verify persistence via Playwright, and record metadata only when ready.
 */
export async function runAuthLogin(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  const homeDir = getHomeDir(opts, deps);
  const log = deps?.log ?? defaultLog;

  let account;
  let timeoutMs;
  try {
    account = validateAccountName(opts?.account ?? 'default');
    timeoutMs = resolveTimeoutMs(opts, DEFAULT_LOGIN_TIMEOUT_SEC);
  } catch (err) {
    return {
      status: 'error',
      account: opts?.account ?? null,
      state: null,
      emailHint: null,
      actionRequired: null,
      error: err.message,
    };
  }
  const profileDir = getProfileDir(homeDir, account);

  const envCheck = await checkPlaywrightAndChrome(env, deps, { requireChromeForLauncher: true });
  if (!envCheck.ok) {
    return {
      status: 'error',
      account,
      state: null,
      emailHint: null,
      actionRequired: envCheck.actionRequired,
      error: envCheck.error,
    };
  }

  const lockFn = deps?.withAccountLock ?? withAccountLock;
  const spawnFn = deps?.spawnNativeChromeForLogin ?? spawnNativeChromeForLogin;
  const inspectFn = deps?.inspectAuthState ?? inspectAuthState;
  const upsertFn = deps?.upsertAccount ?? upsertAccount;

  try {
    return await lockFn(homeDir, account, { command: 'auth login' }, async () => {
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

      log(`Launching native Chrome for account "${account}"...`);

      const spawnRes = await spawnFn({
        chromePath: envCheck.chromePath ?? 'chrome',
        profileDir,
        url: GEMINI_URL,
        timeoutMs,
        onMessage: log,
      });

      if (spawnRes?.timedOut) {
        return {
          status: 'timeout',
          account,
          state: null,
          emailHint: null,
          profileDir,
          actionRequired: `Login window timed out for account "${account}". Re-run auth login --account ${account} and close Chrome after signing in.`,
          error: 'Timed out waiting for manual Chrome login window to close.',
        };
      }

      log(`Verifying saved Gemini session for account "${account}"...`);

      return withPlaywrightPage(deps, { profileDir, headed: Boolean(opts?.headed) }, async (page) => {
        await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded' });
        const auth = await inspectFn(page);

        if (auth?.state === 'ready') {
          const patch = {
            lastLoginAt: new Date().toISOString(),
            setActiveIfEmpty: true,
          };
          if (opts?.label !== undefined) {
            patch.label = opts.label;
          }
          if (typeof auth.emailHint === 'string' && auth.emailHint.length > 0) {
            patch.emailHint = auth.emailHint;
          }
          const updatedConfig = await upsertFn(homeDir, account, patch);

          return {
            status: 'ok',
            account,
            state: 'ready',
            emailHint: auth.emailHint ?? null,
            activeAccount: updatedConfig?.activeAccount ?? account,
            profileDir,
            actionRequired: null,
            error: null,
          };
        }

        if (auth?.state === 'challenge_required') {
          return {
            status: 'challenge_required',
            account,
            state: 'challenge_required',
            emailHint: null,
            profileDir,
            actionRequired: `Google presented a verification challenge for account "${account}". Re-run auth login --account ${account} and complete the challenge in Chrome.`,
            error: 'Verification challenge encountered while verifying login state.',
          };
        }

        return {
          status: 'auth_required',
          account,
          state: auth?.state ?? 'auth_required',
          emailHint: null,
          profileDir,
          actionRequired: `Chrome closed before Google sign-in completed for account "${account}". Re-run auth login --account ${account}, sign in at ${GEMINI_URL}, and close Chrome after Gemini loads.`,
          error: 'Login was not completed before the Chrome window closed.',
        };
      });
    });
  } catch (err) {
    const message = err?.message ?? String(err);
    if (isProfileInUseError(message)) {
      const diagnosis = await diagnoseProfileInUse(profileDir, {
        command: 'auth login',
        account,
        deps,
      });
      return {
        status: 'error',
        account,
        state: null,
        emailHint: null,
        actionRequired: diagnosis.actionRequired,
        error: diagnosis.error,
      };
    }
    return {
      status: 'error',
      account,
      state: null,
      emailHint: null,
      actionRequired: null,
      error: message,
    };
  }
}

/**
 * Inspect local Chrome/Playwright readiness and list saved Gemini account profiles.
 */
export async function runAuthList(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  const homeDir = getHomeDir(opts, deps);
  const chromePath = (deps?.findChromeExecutable ?? findChromeExecutable)(env);
  const playwrightInstalled = await (deps?.isPlaywrightAvailable ?? isPlaywrightAvailable)();
  const { activeAccount, accounts } = await (deps?.listAccounts ?? listAccounts)(homeDir);

  return buildAuthListResult({
    ready: Boolean(chromePath && playwrightInstalled),
    chromePath,
    playwrightInstalled,
    activeAccount,
    accounts,
  });
}

/**
 * Switch the active saved account alias in `config.json`.
 */
export async function runAuthUse(opts = {}, deps = {}) {
  const homeDir = getHomeDir(opts, deps);
  let account;
  try {
    account = validateAccountName(opts?.account);
    const config = await (deps?.useAccount ?? useAccount)(homeDir, account);
    return {
      status: 'ok',
      account,
      activeAccount: config.activeAccount,
      error: null,
    };
  } catch (err) {
    return {
      status: 'error',
      account: account ?? opts?.account ?? null,
      activeAccount: null,
      error: err?.message ?? String(err),
    };
  }
}

/**
 * Launch a persistent Playwright context for the target account and verify live Gemini auth state.
 */
export async function runAuthStatus(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  const homeDir = getHomeDir(opts, deps);

  let account;
  try {
    account = await resolveAccountFromConfig(opts, homeDir, deps, 'default');
  } catch (err) {
    return {
      status: 'error',
      account: opts?.account ?? null,
      state: null,
      emailHint: null,
      url: null,
      actionRequired: null,
      error: err.message,
    };
  }

  const envCheck = await checkPlaywrightAndChrome(env, deps);
  if (!envCheck.ok) {
    return {
      status: 'error',
      account,
      state: null,
      emailHint: null,
      url: null,
      actionRequired: envCheck.actionRequired,
      error: envCheck.error,
    };
  }

  const lockFn = deps?.withAccountLock ?? withAccountLock;
  const inspectFn = deps?.inspectAuthState ?? inspectAuthState;
  const profileDir = getProfileDir(homeDir, account);

  try {
    return await lockFn(homeDir, account, { command: 'auth status' }, async () =>
      withPlaywrightPage(deps, { profileDir, headed: Boolean(opts?.headed) }, async (page) => {
        await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded' });
        const auth = await inspectFn(page);
        const url = auth?.url ?? safePageUrl(page);

        if (auth?.state === 'ready') {
          return {
            status: 'ok',
            account,
            state: 'ready',
            emailHint: auth.emailHint ?? null,
            url,
            actionRequired: null,
            error: null,
          };
        }

        if (auth?.state === 'challenge_required') {
          return {
            status: 'challenge_required',
            account,
            state: 'challenge_required',
            emailHint: null,
            url,
            actionRequired: `Verification challenge detected for account "${account}". Run auth login --account ${account} to complete verification in Chrome.`,
            error: 'Verification challenge required.',
          };
        }

        return {
          status: 'auth_required',
          account,
          state: auth?.state ?? 'auth_required',
          emailHint: null,
          url,
          actionRequired: `Account "${account}" is not signed in. Run auth login --account ${account}.`,
          error: 'Authentication required.',
        };
      }),
    );
  } catch (err) {
    const message = err?.message ?? String(err);
    if (isProfileInUseError(message)) {
      const diagnosis = await diagnoseProfileInUse(profileDir, {
        command: 'auth status',
        account,
        deps,
      });
      return {
        status: 'error',
        account,
        state: null,
        emailHint: null,
        url: null,
        actionRequired: diagnosis.actionRequired,
        error: diagnosis.error,
      };
    }
    return {
      status: 'error',
      account,
      state: null,
      emailHint: null,
      url: null,
      actionRequired: null,
      error: message,
    };
  }
}

/**
 * Acquire the per-account lock and remove an account's metadata and isolated browser profile directory.
 */
export async function runAuthRemove(opts = {}, deps = {}) {
  const homeDir = getHomeDir(opts, deps);
  let account;
  try {
    account = validateAccountName(opts?.account);
  } catch (err) {
    return {
      status: 'error',
      removed: null,
      activeAccount: null,
      error: err.message,
    };
  }

  if (opts?.yes === false) {
    return {
      status: 'error',
      removed: null,
      activeAccount: null,
      error: `Account removal for "${account}" was cancelled (--yes=false).`,
    };
  }

  const lockFn = deps?.withAccountLock ?? withAccountLock;
  const removeFn = deps?.removeAccount ?? removeAccount;

  try {
    return await lockFn(homeDir, account, { command: 'auth remove' }, async () => {
      const removed = await removeFn(homeDir, account);
      return {
        status: 'ok',
        removed: removed.removed,
        activeAccount: removed.activeAccount,
        error: null,
      };
    });
  } catch (err) {
    return {
      status: 'error',
      removed: null,
      activeAccount: null,
      error: err?.message ?? String(err),
    };
  }
}

function buildGenerateFailure(fields) {
  return buildResult({
    backend: 'playwright',
    files: [],
    replyText: '',
    actionRequired: null,
    error: null,
    ...fields,
  });
}

/**
 * Return the chat URL only when it addresses an actual conversation.
 * A bare `/app` URL, `about:blank`, and anything else become null.
 */
function normalizeAttemptChatUrl(raw) {
  try {
    return parseChatUrl(raw).chatUrl;
  } catch {
    return null;
  }
}

/**
 * Resolve the chat URL belonging to the current attempt only. A URL equal to an
 * earlier attempt's chat is treated as stale page state, not as this attempt's chat.
 */
function resolveAttemptChatUrl(pageUrl, genResUrl, attempts) {
  const candidate = normalizeAttemptChatUrl(genResUrl) ?? normalizeAttemptChatUrl(pageUrl);
  if (!candidate) {
    return null;
  }
  return attempts.some((entry) => entry.chatUrl === candidate) ? null : candidate;
}

function mapAttemptStatus(status) {
  if (status === 'ready') {
    return 'ok';
  }
  return VALID_STATUSES.includes(status) ? status : 'error';
}

/**
 * Attach content verification to each downloaded file. Verification never throws
 * upstream and never mutates the file on disk.
 */
async function verifyDownloadedFiles(files, target, verifyFn) {
  const verified = [];
  for (const file of files) {
    let verification;
    try {
      verification = await verifyFn(file?.path, { target });
    } catch (err) {
      verification = {
        ok: false,
        format: null,
        width: null,
        height: null,
        error: err?.message ?? String(err),
      };
    }
    if (!verification || typeof verification !== 'object') {
      verification = {
        ok: false,
        format: null,
        width: null,
        height: null,
        error: 'Verification returned no result.',
      };
    }
    verified.push({ ...file, verification });
  }
  return verified;
}

function describeVerificationFailure(files) {
  const failed = files.filter((file) => file?.verification && file.verification.ok === false);
  if (failed.length === 0) {
    return null;
  }
  const details = failed
    .map((file) => `${file.filename ?? file.path}: ${file.verification.error ?? 'unknown format'}`)
    .join('; ');
  return {
    error: `Downloaded media failed verification: ${details}`,
    actionRequired:
      'The downloaded files were kept at the paths in files[] with their verification details. ' +
      'Generation was not retried; inspect the files before generating again.',
  };
}

/**
 * Execute the canonical 7-step Gemini web media generation workflow under an exclusive account lock.
 */
export async function runGenerate(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  const homeDir = getHomeDir(opts, deps);
  const log = deps?.log ?? defaultLog;

  const target = opts?.target;
  if (!VALID_TARGETS.includes(target)) {
    return buildGenerateFailure({
      status: 'error',
      account: opts?.account ?? null,
      target: target ?? null,
      prompt: typeof opts?.prompt === 'string' ? opts.prompt : '',
      error: `Invalid target "${target}"; expected one of: ${VALID_TARGETS.join(', ')}`,
    });
  }

  let account = null;
  try {
    account = await resolveAccountFromConfig(opts, homeDir, deps, 'default');
  } catch (err) {
    return buildGenerateFailure({
      status: 'error',
      account: opts?.account ?? null,
      target,
      prompt: typeof opts?.prompt === 'string' ? opts.prompt : '',
      error: err.message,
    });
  }

  let prompt = '';
  try {
    prompt = await resolvePromptInput(
      {
        prompt: opts?.prompt,
        'prompt-file': opts?.promptFile ?? opts?.['prompt-file'],
      },
      {
        readFileSync: deps?.readFileSync,
        readStdin: deps?.readStdin,
      },
    );
  } catch (err) {
    return buildGenerateFailure({
      status: 'error',
      account,
      target,
      prompt: '',
      error: err.message,
    });
  }

  if (opts?.backend !== undefined && opts.backend !== 'auto' && opts.backend !== 'playwright') {
    return buildGenerateFailure({
      status: 'error',
      backend: opts.backend,
      account,
      target,
      prompt,
      error: `Backend "${opts.backend}" is not executed by the local Playwright CLI.`,
    });
  }

  const outputDir = opts?.outputDir ?? opts?.['output-dir'];
  const output = opts?.output;
  if (outputDir !== undefined && output !== undefined) {
    return buildGenerateFailure({
      status: 'error',
      account,
      target,
      prompt,
      error: 'Options --output-dir and --output are mutually exclusive',
    });
  }

  let timeoutMs;
  try {
    timeoutMs = resolveTimeoutMs(opts, DEFAULT_TIMEOUTS_SEC[target]);
  } catch (err) {
    return buildGenerateFailure({
      status: 'error',
      account,
      target,
      prompt,
      error: err.message,
    });
  }

  let maxAttempts = 2;
  {
    const raw = opts?.maxAttempts ?? opts?.['max-attempts'];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
        return buildGenerateFailure({
          status: 'error',
          account,
          target,
          prompt,
          error: 'maxAttempts must be an integer between 1 and 5',
        });
      }
      maxAttempts = parsed;
    }
  }
  const retryDelayMs = Number.isFinite(Number(opts?.retryDelayMs))
    ? Math.max(0, Number(opts.retryDelayMs))
    : 5000;
  const verify = Boolean(opts?.verify);
  const verifyFn = deps?.verifyMediaFile ?? verifyMediaFile;

  const envCheck = await checkPlaywrightAndChrome(env, deps);
  if (!envCheck.ok) {
    return buildGenerateFailure({
      status: 'error',
      account,
      target,
      prompt,
      actionRequired: envCheck.actionRequired,
      error: envCheck.error,
    });
  }

  const lockFn = deps?.withAccountLock ?? withAccountLock;
  const inspectFn = deps?.inspectAuthState ?? inspectAuthState;
  const ensureNewChatFn = deps?.ensureNewChat ?? ensureNewChat;
  const selectToolFn = deps?.selectCreationTool ?? selectCreationTool;
  const submitPromptFn = deps?.submitVerbatimPrompt ?? submitVerbatimPrompt;
  const waitGenFn = deps?.waitForGenerationResult ?? waitForGenerationResult;
  const downloadFn = deps?.downloadGeneratedMedia ?? downloadGeneratedMedia;

  const profileDir = getProfileDir(homeDir, account);
  const diagnosticsDir = getDiagnosticsDir(homeDir);
  const cwd = opts?.cwd ?? process.cwd();

  const profileInUseFn = deps?.isProfileInUse ?? isProfileInUse;

  try {
    return await lockFn(homeDir, account, { command: `generate:${target}` }, async () => {
      // Run the profile preflight only after the account lock: a concurrent CLI run owns both the lock
      // and its headless Chrome, and must be reported as a lock conflict, not as a Chrome to close.
      try {
        const profileState = await profileInUseFn(profileDir);
        if (profileState?.inUse) {
          const diagnosis = await diagnoseProfileInUse(profileDir, {
            command: 'generate',
            pid: profileState.pid,
            account,
            target,
            deps,
          });
          return buildGenerateFailure({
            status: 'error',
            account,
            target,
            prompt,
            actionRequired: diagnosis.actionRequired,
            error: diagnosis.error,
          });
        }
      } catch {
        // Preflight is best-effort; let Playwright surface its own launch error if this check fails.
      }

      return withPlaywrightPage(deps, { profileDir, headed: Boolean(opts?.headed) }, async (page) => {
        let lastUrl = null;
        const attempts = [];
        try {
          log(`Opening ${GEMINI_URL} for account "${account}"...`);
          await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded' });
          lastUrl = safePageUrl(page);

          const auth = await inspectFn(page);
          lastUrl = auth?.url ?? safePageUrl(page) ?? lastUrl;

          if (auth?.state === 'challenge_required') {
            return buildGenerateFailure({
              status: 'challenge_required',
              account,
              target,
              prompt,
              chatUrl: lastUrl,
              actionRequired: `Verification challenge detected for account "${account}". Run auth login --account ${account} to complete verification in Chrome.`,
              error: 'Verification challenge required.',
            });
          }

          if (auth?.state !== 'ready') {
            return buildGenerateFailure({
              status: 'auth_required',
              account,
              target,
              prompt,
              chatUrl: lastUrl,
              actionRequired: `Account "${account}" is not signed in. Run auth login --account ${account}.`,
              error: 'Authentication required.',
            });
          }

          for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (attempt > 1) {
              log(`Gemini reported a transient error; retrying (attempt ${attempt}/${maxAttempts})...`);
            }

            log('Ensuring a clean New Chat...');
            await ensureNewChatFn(page);
            lastUrl = safePageUrl(page) ?? lastUrl;

            log(`Selecting "${target}" creation tool...`);
            const toolRes = await selectToolFn(page, target);
            if (!toolRes?.ok) {
              if (toolRes?.status === 'ui_changed') {
                await captureDiagnosticsSafely(deps, page, diagnosticsDir, `generate-${target}-ui-changed`);
                return buildGenerateFailure({
                  status: 'ui_changed',
                  account,
                  target,
                  prompt,
                  chatUrl: safePageUrl(page) ?? lastUrl,
                  actionRequired: `Gemini UI changed while selecting "${target}". Inspect diagnostics in ${diagnosticsDir}.`,
                  error: toolRes.error ?? 'Gemini UI changed.',
                  attempts,
                });
              }

              if (toolRes?.status === 'auth_required') {
                return buildGenerateFailure({
                  status: 'auth_required',
                  account,
                  target,
                  prompt,
                  chatUrl: safePageUrl(page) ?? lastUrl,
                  actionRequired: `Account "${account}" is not signed in. Run auth login --account ${account}.`,
                  error: toolRes.error ?? 'Authentication required.',
                  attempts,
                });
              }

              return buildGenerateFailure({
                status: 'tool_unavailable',
                account,
                target,
                prompt,
                chatUrl: safePageUrl(page) ?? lastUrl,
                actionRequired: `Creation tool "${target}" is unavailable for account "${account}".`,
                error: toolRes?.error ?? `Creation tool "${target}" is unavailable.`,
                attempts,
              });
            }

            // The chip can render before Gemini's request state includes the tool. Give Angular a
            // short beat so the first turn is not submitted against a text-only tool set.
            await delay(500);

            const attemptRecord = { attempt, status: 'error', chatUrl: null, error: null };
            try {
              log('Submitting prompt verbatim...');
              await submitPromptFn(page, prompt);
            } catch (err) {
              attemptRecord.chatUrl = resolveAttemptChatUrl(safePageUrl(page), null, attempts);
              attemptRecord.error = err?.message ?? String(err);
              attempts.push(attemptRecord);
              throw err;
            }

            let genRes;
            try {
              log(`Waiting for ${target} generation...`);
              genRes = await waitGenFn(page, {
                target,
                timeoutMs,
                pollMs: opts?.pollMs,
              });
            } catch (err) {
              attemptRecord.chatUrl = resolveAttemptChatUrl(safePageUrl(page), null, attempts);
              attemptRecord.error = err?.message ?? String(err);
              attempts.push(attemptRecord);
              throw err;
            }

            lastUrl = genRes?.chatUrl || safePageUrl(page) || lastUrl;
            attemptRecord.chatUrl = resolveAttemptChatUrl(safePageUrl(page), genRes?.chatUrl, attempts);
            attemptRecord.status = mapAttemptStatus(genRes?.status);
            attemptRecord.error = typeof genRes?.error === 'string' ? genRes.error : null;
            attempts.push(attemptRecord);

            if (genRes?.status === 'quota_exceeded') {
              return buildGenerateFailure({
                status: 'quota_exceeded',
                account,
                target,
                prompt,
                chatUrl: lastUrl,
                replyText: genRes.replyText ?? '',
                actionRequired: 'Account quota exceeded. Switch accounts with auth use or retry later.',
                error: genRes.error ?? 'Quota exceeded.',
                attempts,
              });
            }

            if (genRes?.status === 'policy_refused') {
              return buildGenerateFailure({
                status: 'policy_refused',
                account,
                target,
                prompt,
                chatUrl: lastUrl,
                replyText: genRes.replyText ?? '',
                actionRequired: 'Gemini refused the prompt due to safety or content policy.',
                error: genRes.error ?? 'Generation refused by safety/content policy.',
                attempts,
              });
            }

            if (genRes?.status === 'timeout') {
              await captureDiagnosticsSafely(deps, page, diagnosticsDir, `generate-${target}-timeout`);
              return buildGenerateFailure({
                status: 'timeout',
                account,
                target,
                prompt,
                chatUrl: lastUrl,
                replyText: genRes.replyText ?? '',
                actionRequired: 'Generation timed out. Check chatUrl in browser to see if generation finished.',
                error: genRes.error ?? 'Timed out waiting for generation.',
                attempts,
              });
            }

            if (genRes?.status === 'ready') {
              log('Downloading generated media...');
              let files;
              try {
                files = await downloadFn(page, {
                  target,
                  outputDir,
                  output,
                  cwd,
                  now: opts?.now,
                });
              } catch (err) {
                attemptRecord.status = 'error';
                attemptRecord.error = err?.message ?? String(err);
                throw err;
              }

              if (verify) {
                files = await verifyDownloadedFiles(files, target, verifyFn);
                const verificationFailure = describeVerificationFailure(files);
                if (verificationFailure) {
                  attemptRecord.status = 'error';
                  attemptRecord.error = verificationFailure.error;
                  return buildGenerateFailure({
                    status: 'error',
                    account,
                    target,
                    prompt,
                    chatUrl: lastUrl,
                    files,
                    replyText: genRes.replyText ?? '',
                    actionRequired: verificationFailure.actionRequired,
                    error: verificationFailure.error,
                    attempts,
                  });
                }
              }

              return buildResult({
                status: 'ok',
                backend: 'playwright',
                account,
                target,
                prompt,
                chatUrl: lastUrl,
                files,
                replyText: genRes.replyText ?? '',
                actionRequired: null,
                error: null,
                attempts,
              });
            }

            const canRetry = genRes?.retryable === true && attempt < maxAttempts;
            if (canRetry) {
              await delay(retryDelayMs);
              continue;
            }

            return buildGenerateFailure({
              status: 'error',
              account,
              target,
              prompt,
              chatUrl: lastUrl,
              replyText: genRes?.replyText ?? '',
              error: genRes?.error ?? 'Generation did not produce downloadable media.',
              attempts,
            });
          }

          return buildGenerateFailure({
            status: 'error',
            account,
            target,
            prompt,
            chatUrl: safePageUrl(page) ?? lastUrl,
            error: 'Generation attempts exhausted.',
            attempts,
          });
        } catch (err) {
          return buildGenerateFailure({
            status: 'error',
            account,
            target,
            prompt,
            chatUrl: safePageUrl(page) ?? lastUrl,
            error: err?.message ?? String(err),
            attempts,
          });
        }
      });
    });
  } catch (err) {
    const message = err?.message ?? String(err);
    if (isProfileInUseError(message)) {
      const diagnosis = await diagnoseProfileInUse(profileDir, {
        command: 'generate',
        account,
        target,
        deps,
      });
      return buildGenerateFailure({
        status: 'error',
        account,
        target,
        prompt,
        actionRequired: diagnosis.actionRequired,
        error: diagnosis.error,
      });
    }
    return buildGenerateFailure({
      status: 'error',
      account,
      target,
      prompt,
      error: message,
    });
  }
}

function buildRecoverFailure(fields) {
  return buildResult({
    status: 'error',
    backend: 'playwright',
    account: null,
    target: null,
    prompt: '',
    chatUrl: null,
    files: [],
    replyText: '',
    actionRequired: null,
    error: null,
    ...fields,
  });
}

/**
 * Validate a Gemini chat URL, returning the requested URL and its conversation id.
 * Only `https://gemini.google.com/app/<id>` and `/u/<n>/app/<id>` are accepted; a bare `/app` is not a chat.
 */
export function parseChatUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length === 0) {
    throw new Error('Missing chat URL: provide --chat-url <https://gemini.google.com/app/...>');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid chat URL "${value}"; expected https://gemini.google.com/app/<id>`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid chat URL "${value}"; expected an https URL`);
  }
  if (parsed.hostname.toLowerCase() !== 'gemini.google.com') {
    throw new Error(`Invalid chat URL "${value}"; expected host gemini.google.com`);
  }
  if (parsed.port !== '') {
    throw new Error(`Invalid chat URL "${value}"; expected the default https port`);
  }

  const match = parsed.pathname.match(CHAT_PATH_RE);
  if (!match) {
    throw new Error(
      `Invalid chat URL "${value}"; expected a path of /app/<id> or /u/<n>/app/<id>`,
    );
  }

  return { chatUrl: value, chatId: match[2] };
}

function chatIdFromUrl(url) {
  try {
    const match = new URL(String(url ?? '')).pathname.match(CHAT_PATH_RE);
    return match ? match[2] : null;
  } catch {
    return null;
  }
}

/**
 * Allow a few seconds for Gemini to settle on the requested chat (for example a `/u/<n>/app/<id>`
 * redirect) before concluding that the chat does not belong to this account.
 */
async function waitForRequestedChat(page, chatId, graceMs, pollMs) {
  const deadline = Date.now() + graceMs;
  while (true) {
    const url = safePageUrl(page) ?? '';
    if (chatIdFromUrl(url) === chatId) {
      return { ok: true, url };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, url };
    }
    await delay(Math.min(pollMs, remaining));
  }
}

function describeAttachFailure(attach, profileDir) {
  const pid = attach?.ownerPid;
  const who = pid ? `Chrome (PID ${pid})` : 'The Chrome that owns the profile';
  if (attach?.reason === 'verification-failed') {
    const portPart = attach?.port ? `CDP port ${attach.port}` : 'its CDP endpoint';
    return {
      actionRequired:
        `${who} owns profile "${profileDir}", but ownership of ${portPart} could not be verified. ` +
        'Close that Chrome window and retry recover.',
      error:
        attach?.error ??
        `Could not verify that the Chrome owning profile "${profileDir}" is this account's Chrome.`,
    };
  }
  const reasonText =
    attach?.reason === 'no-debugging-port'
      ? 'was not started with a usable --remote-debugging-port'
      : 'could not be inspected for a usable --remote-debugging-port';
  return {
    actionRequired:
      `${who} owns profile "${profileDir}" but ${reasonText}. ` +
      'Close that Chrome window and retry recover, or restart Chrome with --remote-debugging-port.',
    error: attach?.error ?? `${who} cannot be attached over CDP.`,
  };
}

/**
 * Download already-generated media from an existing Gemini chat without submitting any prompt.
 *
 * When the profile is free this launches Playwright as `generate` does. When a Chrome already owns
 * the profile it attaches over a CDP endpoint that is verified to belong to the same profile, opens
 * its own tab, and downloads through that Chrome without touching any existing tab or the browser.
 */
export async function runRecover(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  const homeDir = getHomeDir(opts, deps);
  const log = deps?.log ?? defaultLog;

  const target = opts?.target;
  if (!VALID_TARGETS.includes(target)) {
    return buildRecoverFailure({
      status: 'error',
      account: opts?.account ?? null,
      target: target ?? null,
      error: `Invalid target "${target}"; expected one of: ${VALID_TARGETS.join(', ')}`,
    });
  }

  let chatUrl = null;
  let chatId = null;
  try {
    ({ chatUrl, chatId } = parseChatUrl(opts?.chatUrl ?? opts?.['chat-url']));
  } catch (err) {
    return buildRecoverFailure({
      status: 'error',
      account: opts?.account ?? null,
      target,
      error: err.message,
    });
  }

  const outputDir = opts?.outputDir ?? opts?.['output-dir'];
  const output = opts?.output;
  if (outputDir !== undefined && output !== undefined) {
    return buildRecoverFailure({
      status: 'error',
      account: opts?.account ?? null,
      target,
      chatUrl,
      error: 'Options --output-dir and --output are mutually exclusive',
    });
  }

  let account;
  try {
    account = await resolveAccountFromConfig(opts, homeDir, deps, 'default');
  } catch (err) {
    return buildRecoverFailure({
      status: 'error',
      account: opts?.account ?? null,
      target,
      chatUrl,
      error: err.message,
    });
  }

  let timeoutMs;
  try {
    timeoutMs = resolveTimeoutMs(opts, DEFAULT_TIMEOUTS_SEC[target]);
  } catch (err) {
    return buildRecoverFailure({ status: 'error', account, target, chatUrl, error: err.message });
  }
  const verify = Boolean(opts?.verify);
  const verifyFn = deps?.verifyMediaFile ?? verifyMediaFile;

  const checkPw = !deps?.launchPlaywrightContext || Boolean(deps?.isPlaywrightAvailable);
  if (checkPw) {
    const playwrightReady = await (deps?.isPlaywrightAvailable ?? isPlaywrightAvailable)();
    if (!playwrightReady) {
      return buildRecoverFailure({
        status: 'error',
        account,
        target,
        chatUrl,
        actionRequired: 'Install dependencies with npm install in the skill directory.',
        error: 'Playwright Chromium launcher is not available.',
      });
    }
  }

  const lockFn = deps?.withAccountLock ?? withAccountLock;
  const inspectFn = deps?.inspectAuthState ?? inspectAuthState;
  const waitGenFn = deps?.waitForGenerationResult ?? waitForGenerationResult;
  const downloadFn = deps?.downloadGeneratedMedia ?? downloadGeneratedMedia;
  const profileInUseFn = deps?.isProfileInUse ?? isProfileInUse;
  const resolveAttachFn = deps?.resolveCdpAttachTarget ?? resolveCdpAttachTarget;
  const withCdpBrowserFn = deps?.withCdpBrowser ?? withCdpBrowser;
  const withAttachedPageFn = deps?.withAttachedPage ?? withAttachedPage;
  const createCdpSessionFn = deps?.createCdpDownloadSession ?? createCdpDownloadSession;

  const profileDir = getProfileDir(homeDir, account);
  const diagnosticsDir = getDiagnosticsDir(homeDir);
  const cwd = opts?.cwd ?? process.cwd();
  const chatGraceMs =
    Number.isFinite(Number(opts?.chatUrlGraceMs)) && Number(opts.chatUrlGraceMs) >= 0
      ? Number(opts.chatUrlGraceMs)
      : DEFAULT_CHAT_URL_GRACE_MS;
  const chatPollMs =
    Number.isFinite(Number(opts?.pollMs)) && Number(opts.pollMs) > 0 ? Number(opts.pollMs) : 250;

  const recoverFromPage = async (page, backend, startDownload) => {
    try {
      log(`Opening existing chat ${chatUrl} for account "${account}"...`);
      await page.goto(chatUrl, { waitUntil: 'domcontentloaded' });

      const auth = await inspectFn(page);

      if (auth?.state === 'challenge_required') {
        return buildRecoverFailure({
          status: 'challenge_required',
          backend,
          account,
          target,
          chatUrl,
          actionRequired: `Verification challenge detected for account "${account}". Run auth login --account ${account} to complete verification in Chrome.`,
          error: 'Verification challenge required.',
        });
      }

      if (auth?.state !== 'ready') {
        return buildRecoverFailure({
          status: 'auth_required',
          backend,
          account,
          target,
          chatUrl,
          actionRequired: `Account "${account}" is not signed in. Run auth login --account ${account}.`,
          error: 'Authentication required.',
        });
      }

      const chatRes = await waitForRequestedChat(page, chatId, chatGraceMs, chatPollMs);
      if (!chatRes.ok) {
        return buildRecoverFailure({
          status: 'error',
          backend,
          account,
          target,
          chatUrl,
          actionRequired:
            `Gemini did not open chat "${chatId}" for account "${account}". ` +
            'Check that --chat-url belongs to this account, or pass --account <name>.',
          error:
            `Chat "${chatId}" was not found for account "${account}"` +
            ` (current URL: ${chatRes.url || 'unknown'}).`,
        });
      }

      log(`Waiting for existing ${target} media in chat ${chatId}...`);
      const genRes = await waitGenFn(page, { target, timeoutMs, pollMs: opts?.pollMs });

      if (genRes?.status === 'quota_exceeded') {
        return buildRecoverFailure({
          status: 'quota_exceeded',
          backend,
          account,
          target,
          chatUrl,
          replyText: genRes.replyText ?? '',
          actionRequired: 'Account quota exceeded. Switch accounts with auth use or retry later.',
          error: genRes.error ?? 'Quota exceeded.',
        });
      }

      if (genRes?.status === 'policy_refused') {
        return buildRecoverFailure({
          status: 'policy_refused',
          backend,
          account,
          target,
          chatUrl,
          replyText: genRes.replyText ?? '',
          actionRequired: 'Gemini refused the prompt due to safety or content policy.',
          error: genRes.error ?? 'Generation refused by safety/content policy.',
        });
      }

      if (genRes?.status === 'timeout') {
        await captureDiagnosticsSafely(deps, page, diagnosticsDir, `recover-${target}-timeout`);
        return buildRecoverFailure({
          status: 'timeout',
          backend,
          account,
          target,
          chatUrl,
          replyText: genRes.replyText ?? '',
          actionRequired: 'Generation timed out. Check chatUrl in browser to see if generation finished.',
          error: genRes.error ?? 'Timed out waiting for generation.',
        });
      }

      if (genRes?.status !== 'ready') {
        return buildRecoverFailure({
          status: 'error',
          backend,
          account,
          target,
          chatUrl,
          replyText: genRes?.replyText ?? '',
          error: genRes?.error ?? 'No downloadable media was found in this chat.',
        });
      }

      log('Downloading media from the existing chat...');
      let files = await downloadFn(page, {
        target,
        outputDir,
        output,
        cwd,
        now: opts?.now,
        startDownload,
      });

      if (verify) {
        files = await verifyDownloadedFiles(files, target, verifyFn);
        const verificationFailure = describeVerificationFailure(files);
        if (verificationFailure) {
          return buildRecoverFailure({
            status: 'error',
            backend,
            account,
            target,
            chatUrl,
            files,
            replyText: genRes.replyText ?? '',
            actionRequired: verificationFailure.actionRequired,
            error: verificationFailure.error,
          });
        }
      }

      return buildResult({
        status: 'ok',
        backend,
        account,
        target,
        prompt: '',
        chatUrl,
        files,
        replyText: genRes.replyText ?? '',
        actionRequired: null,
        error: null,
      });
    } catch (err) {
      return buildRecoverFailure({
        status: 'error',
        backend,
        account,
        target,
        chatUrl,
        error: err?.message ?? String(err),
      });
    }
  };

  try {
    return await lockFn(homeDir, account, { command: `recover:${target}` }, async () => {
      let profileState = { inUse: false, pid: null };
      try {
        profileState = await profileInUseFn(profileDir);
      } catch {
        // Preflight is best-effort; Playwright will surface its own launch error if this check fails.
      }

      if (!profileState?.inUse) {
        const envCheck = await checkPlaywrightAndChrome(env, deps);
        if (!envCheck.ok) {
          return buildRecoverFailure({
            status: 'error',
            account,
            target,
            chatUrl,
            actionRequired: envCheck.actionRequired,
            error: envCheck.error,
          });
        }
        return withPlaywrightPage(deps, { profileDir, headed: Boolean(opts?.headed) }, (page) =>
          recoverFromPage(page, 'playwright', undefined),
        );
      }

      const attach = await resolveAttachFn(profileDir, {
        ownerPid: profileState.pid,
        readProcessCommandLine: deps?.readProcessCommandLine ?? readProcessCommandLine,
        verifyCdpProfile: deps?.verifyCdpProfile ?? verifyCdpProfile,
      });

      if (!attach?.ok) {
        const failure = describeAttachFailure(
          { ...attach, ownerPid: attach?.ownerPid ?? profileState.pid },
          profileDir,
        );
        return buildRecoverFailure({
          status: 'error',
          backend: 'chrome-mcp',
          account,
          target,
          chatUrl,
          actionRequired: failure.actionRequired,
          error: failure.error,
        });
      }

      const attachDeps = {};
      if (typeof deps?.connectOverCDP === 'function') {
        attachDeps.connectOverCDP = deps.connectOverCDP;
      }
      if (deps?.playwrightMod) {
        attachDeps.playwrightMod = deps.playwrightMod;
      }

      return withCdpBrowserFn(
        attach.port,
        (browser) =>
          withAttachedPageFn(browser, async (page) => {
            const session = await createCdpSessionFn(browser, page, { timeoutMs });
            try {
              return await recoverFromPage(page, 'chrome-mcp', session.startDownload);
            } finally {
              try {
                await session.close();
              } catch {
                // Restore/cleanup failures must never replace the primary result.
              }
            }
          }),
        attachDeps,
      );
    });
  } catch (err) {
    const message = err?.message ?? String(err);
    if (isProfileInUseError(message)) {
      const diagnosis = await diagnoseProfileInUse(profileDir, {
        command: 'recover',
        account,
        target,
        deps,
      });
      return buildRecoverFailure({
        status: 'error',
        account,
        target,
        chatUrl,
        actionRequired: diagnosis.actionRequired,
        error: diagnosis.error,
      });
    }
    return buildRecoverFailure({ status: 'error', account, target, chatUrl, error: message });
  }
}

/**
 * Capture a baseline snapshot of `downloadDir` and optionally write it as JSON to `outFile`.
 */
export async function runDownloadsSnapshot(opts = {}, deps = {}) {
  const env = getEnv(opts, deps);
  try {
    const downloadDir =
      opts?.downloadDir ??
      opts?.['download-dir'] ??
      (deps?.resolveDownloadDir ?? resolveDownloadDir)(env);

    const snapshot = await (deps?.snapshotDownloadDir ?? snapshotDownloadDir)(downloadDir);
    const outFile = opts?.outFile ?? opts?.output;

    if (typeof outFile === 'string' && outFile.trim().length > 0) {
      const resolvedPath = path.resolve(opts?.cwd ?? process.cwd(), outFile);
      await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
      await fs.promises.writeFile(resolvedPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      return {
        status: 'ok',
        snapshot,
        snapshotPath: resolvedPath,
      };
    }

    return {
      status: 'ok',
      snapshot,
    };
  } catch (err) {
    return {
      status: 'error',
      error: err?.message ?? String(err),
    };
  }
}

/**
 * Wait for newly completed downloads relative to a snapshot and copy or move them to the target output path.
 */
export async function runDownloadsCollect(opts = {}, deps = {}) {
  const target = opts?.target;
  if (!VALID_TARGETS.includes(target)) {
    return {
      status: 'error',
      files: [],
      error: `Invalid target "${target}"; expected one of: ${VALID_TARGETS.join(', ')}`,
    };
  }

  const outputDir = opts?.outputDir ?? opts?.['output-dir'];
  const output = opts?.output;
  if (outputDir !== undefined && output !== undefined) {
    return {
      status: 'error',
      files: [],
      error: 'Options --output-dir and --output are mutually exclusive',
    };
  }

  const mode = opts?.mode === undefined ? 'copy' : opts.mode;
  if (mode !== 'copy' && mode !== 'move') {
    return {
      status: 'error',
      files: [],
      error: `Invalid collect mode "${mode}"; expected "copy" or "move"`,
    };
  }

  let timeoutMs;
  let minFiles;
  try {
    timeoutMs = resolveTimeoutMs(opts, DEFAULT_COLLECT_TIMEOUT_SEC);
    const rawMinFiles = opts?.minFiles ?? opts?.['min-files'];
    minFiles = rawMinFiles !== undefined ? parsePositiveInt(rawMinFiles, 'minFiles') : 1;
  } catch (err) {
    return {
      status: 'error',
      files: [],
      error: err.message,
    };
  }

  let snapshot = null;
  try {
    if (opts?.snapshot && typeof opts.snapshot === 'object') {
      snapshot = opts.snapshot;
    } else {
      const snapPath = opts?.snapshotPath ?? (typeof opts?.snapshot === 'string' ? opts.snapshot : null);
      if (!snapPath) {
        return {
          status: 'error',
          files: [],
          error: 'Missing snapshot: provide --snapshot <file> or snapshot object.',
        };
      }
      const resolvedSnapPath = path.resolve(opts?.cwd ?? process.cwd(), snapPath);
      const raw = await fs.promises.readFile(resolvedSnapPath, 'utf8');
      snapshot = JSON.parse(raw);
    }
  } catch (err) {
    return {
      status: 'error',
      files: [],
      error: err?.message ?? String(err),
    };
  }

  let sourcePaths;
  try {
    sourcePaths = await (deps?.waitForNewDownloads ?? waitForNewDownloads)(snapshot, {
      timeoutMs,
      pollMs: opts?.pollMs,
      settleMs: opts?.settleMs,
      minFiles,
    });
  } catch (err) {
    const message = err?.message ?? String(err);
    return {
      status: /timeout/i.test(message) ? 'timeout' : 'error',
      files: [],
      error: message,
    };
  }

  try {
    const files = await (deps?.collectDownloadedFiles ?? collectDownloadedFiles)(sourcePaths, {
      target,
      outputDir,
      output,
      mode,
      cwd: opts?.cwd,
      now: opts?.now,
    });
    return {
      status: 'ok',
      files,
      error: null,
    };
  } catch (err) {
    return {
      status: 'error',
      files: [],
      error: err?.message ?? String(err),
    };
  }
}
