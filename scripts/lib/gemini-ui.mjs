import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GEMINI_URL, LOCATORS } from './constants.mjs';
import { resolveOutputPaths } from './contract.mjs';
import { inferMimeType } from './download-watcher.mjs';

const MODEL_TURN_SELECTORS = Object.freeze([
  'model-response',
  '[data-testid="model-response"]',
  '[data-test-id="model-response"]',
  '[data-message-author-role="model"]',
  'message-content',
]);
const CONVERSATION_TURN_SELECTOR =
  'user-query, model-response, [data-testid="conversation-turn"], [data-test-id="conversation-turn"]';
const COMPOSER_FALLBACK_SELECTOR =
  '[role="textbox"][contenteditable="true"], rich-textarea [contenteditable="true"], textarea[aria-label]';
const MENU_CONTAINER_SELECTOR = '[role="menu"], [role="listbox"], .cdk-overlay-pane';
const COMPOSER_CONTAINER_SELECTOR =
  'input-area, .input-area, [class*="composer" i], [class*="input-area" i], [data-testid*="composer" i]';
const SUGGESTION_CONTAINER_PARTS = [
  '[data-test-id*="suggestion" i]',
  '[data-testid*="suggestion" i]',
  '[class*="suggestion" i]',
  '[data-test-id*="starter" i]',
  '[data-testid*="starter" i]',
  '[class*="starter" i]',
];
const SUGGESTION_ITEM_SELECTOR = SUGGESTION_CONTAINER_PARTS.flatMap((container) =>
  ['button', '[role="button"]', '[role="status"]', '[aria-label]'].map((child) => `${container} ${child}`),
).join(', ');
const SUGGESTION_ANCESTOR_XPATH =
  'xpath=ancestor::*[' +
  'contains(translate(@data-test-id,"SUGGESTION","suggestion"),"suggestion") or ' +
  'contains(translate(@data-testid,"SUGGESTION","suggestion"),"suggestion") or ' +
  'contains(translate(@class,"SUGGESTION","suggestion"),"suggestion") or ' +
  'contains(translate(@data-test-id,"STARTER","starter"),"starter") or ' +
  'contains(translate(@data-testid,"STARTER","starter"),"starter") or ' +
  'contains(translate(@class,"STARTER","starter"),"starter")' +
  ']';
const IMAGE_MEDIA_SELECTOR =
  'generated-image img, single-image img, [data-testid*="generated"] img, [data-test-id*="generated"] img, img[alt*="Generated" i], img[alt*="生成"]';
const VIDEO_MEDIA_SELECTOR = 'video, [data-testid*="video"] video, [data-test-id*="video"] video';
const MUSIC_MEDIA_SELECTOR = [
  'audio',
  '[data-testid*="audio"]',
  '[data-test-id*="audio"]',
  '[data-testid*="music"] button[aria-label*="Play" i]',
  '[data-test-id*="music"] button[aria-label*="Play" i]',
  '[data-testid*="music"] button[aria-label*="播放"]',
  '[data-test-id*="music"] button[aria-label*="播放"]',
  '[data-testid*="audio"] button[aria-label*="Play" i]',
  '[data-test-id*="audio"] button[aria-label*="Play" i]',
  '[data-testid*="audio"] button[aria-label*="播放"]',
  '[data-test-id*="audio"] button[aria-label*="播放"]',
  '[aria-label*="music player" i]',
  '[aria-label*="audio player" i]',
  '[aria-label*="音乐播放器"]',
  '[aria-label*="音频播放器"]',
].join(', ');

const DEFAULT_GENERATION_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 500;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;

const DEFAULT_FILENAME_BY_TARGET = Object.freeze({
  image: 'gemini-image.png',
  video: 'gemini-video.mp4',
  music: 'gemini-music.m4a',
});

const DOWNLOAD_FORMAT_LABELS = Object.freeze({
  image: Object.freeze([]),
  video: Object.freeze(['视频', 'Video', 'MP4']),
  music: Object.freeze(['MP3 音轨', '纯音频', 'MP3 track', 'Audio only', 'MP3']),
});

const TOOL_INTRO_DISMISS_LABELS = Object.freeze([
  '立即体验',
  '开始体验',
  '开始使用',
  'Try it now',
  'Try now',
  'Get started',
]);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function includesAny(haystackLower, needles) {
  return needles.some((needle) => haystackLower.includes(needle.toLowerCase()));
}

function isChallengeUrl(url) {
  const lower = String(url || '').toLowerCase();
  return lower.includes('/challenge') || lower.includes('google.com/sorry') || lower.includes('recaptcha');
}

function isGeminiAppUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.hostname.toLowerCase() === 'gemini.google.com';
  } catch {
    return false;
  }
}

/**
 * Pure classifier for Gemini page authentication and anti-bot challenge state.
 */
export function classifyPageState(obs) {
  const url = String(obs?.url || '');
  const lowerBody = String(obs?.bodyText || '').toLowerCase();

  if (isChallengeUrl(url) || includesAny(lowerBody, LOCATORS.challengeIndicators)) {
    return 'challenge_required';
  }
  if (!isGeminiAppUrl(url)) {
    return 'auth_required';
  }
  if (obs?.hasSignInButton) {
    return 'auth_required';
  }
  if (obs?.hasComposer) {
    return 'ready';
  }
  return 'auth_required';
}

/**
 * Pure classifier for the latest Gemini generation turn outcome.
 * Evaluates refusal indicators before generic quota retry strings and never treats text-only replies as ready.
 */
export function classifyResponseOutcome(obs) {
  if (obs?.isGenerating) {
    return 'generating';
  }

  const lowerReply = String(obs?.replyText || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'");
  if (obs?.hasMedia && obs?.hasDownloadButton) {
    return 'ready';
  }
  if (includesAny(lowerReply, LOCATORS.refusalIndicators)) {
    return 'policy_refused';
  }
  if (includesAny(lowerReply, LOCATORS.quotaIndicators)) {
    return 'quota_exceeded';
  }
  if (obs?.isComplete && includesAny(lowerReply, LOCATORS.transientErrorIndicators)) {
    return 'transient_error';
  }
  return 'text_only';
}

/**
 * Extract an email address or account display hint from a Google account button's `aria-label`.
 */
export function parseAccountHint(ariaLabel) {
  if (typeof ariaLabel !== 'string') {
    return null;
  }
  const trimmed = ariaLabel.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const emailMatch = trimmed.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (emailMatch) {
    return emailMatch[0];
  }

  const stripped = trimmed
    .replace(/^(?:Google\s*(?:Account|账号)|账号信息|Account)\s*[:：-]?\s*/i, '')
    .trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * Determine whether the Gemini page is at a clean New Chat state with zero existing turns.
 */
export function isChatClean(obs) {
  const turnCount = Number(obs?.turnCount ?? 0);
  if (!Number.isFinite(turnCount) || turnCount !== 0) {
    return false;
  }
  try {
    const parsed = new URL(String(obs?.url || ''));
    if (parsed.hostname.toLowerCase() !== 'gemini.google.com') {
      return false;
    }
    return /^\/(?:u\/\d+\/)?app\/?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function getElementAt(loc, index) {
  if (index === 0 && typeof loc.first === 'function') {
    return loc.first();
  }
  if (typeof loc.nth === 'function') {
    return loc.nth(index);
  }
  return loc;
}

async function safeCount(loc) {
  if (!loc) return 0;
  try {
    if (typeof loc.count === 'function') {
      return await loc.count();
    }
    return (await isVisible(loc)) ? 1 : 0;
  } catch {
    return 0;
  }
}

async function isVisible(loc) {
  if (!loc) return false;
  try {
    if (typeof loc.isVisible === 'function') {
      return Boolean(await loc.isVisible());
    }
    return false;
  } catch {
    return false;
  }
}

async function isDisabled(loc) {
  if (!loc) return false;
  try {
    if (typeof loc.isDisabled === 'function' && (await loc.isDisabled())) {
      return true;
    }
    if (typeof loc.isEnabled === 'function' && !(await loc.isEnabled())) {
      return true;
    }
    if (typeof loc.getAttribute === 'function') {
      const ariaDisabled = await loc.getAttribute('aria-disabled');
      if (ariaDisabled === 'true') {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function readText(loc) {
  if (!loc) return '';
  try {
    if (typeof loc.innerText === 'function') {
      return String((await loc.innerText()) ?? '');
    }
  } catch {
    // Fall back to textContent when innerText fails.
  }
  try {
    if (typeof loc.textContent === 'function') {
      return String((await loc.textContent()) ?? '');
    }
  } catch {
    // Ignore read failure.
  }
  return '';
}

async function collectVisibleMatches(loc) {
  const count = await safeCount(loc);
  const matches = [];
  for (let i = 0; i < count; i += 1) {
    const item = getElementAt(loc, i);
    if (await isVisible(item)) {
      matches.push(item);
    }
  }
  return matches;
}

async function findByRolesAndNames(root, roles, names, opts = {}) {
  const includeLabel = Boolean(opts.includeLabel);
  const includePlaceholder = Boolean(opts.includePlaceholder);
  const includeText = Boolean(opts.includeText);
  const exactPasses = opts.exactOnly ? [true] : [true, false];

  for (const exact of exactPasses) {
    for (const name of names) {
      if (!exact && name.length <= 1) {
        continue;
      }
      if (typeof root.getByRole === 'function') {
        for (const role of roles) {
          const matches = await collectVisibleMatches(root.getByRole(role, { name, exact }));
          if (matches.length > 0) {
            return { locator: matches[0], matchedLabel: name };
          }
        }
      }
      if (includeLabel && typeof root.getByLabel === 'function') {
        const matches = await collectVisibleMatches(root.getByLabel(name, { exact }));
        if (matches.length > 0) {
          return { locator: matches[0], matchedLabel: name };
        }
      }
      if (includePlaceholder && typeof root.getByPlaceholder === 'function') {
        const matches = await collectVisibleMatches(root.getByPlaceholder(name, { exact }));
        if (matches.length > 0) {
          return { locator: matches[0], matchedLabel: name };
        }
      }
      if (includeText && typeof root.getByText === 'function') {
        const matches = await collectVisibleMatches(root.getByText(name, { exact }));
        if (matches.length > 0) {
          return { locator: matches[0], matchedLabel: name };
        }
      }
    }
  }

  return null;
}

async function findComposer(page) {
  const match = await findByRolesAndNames(page, ['textbox'], LOCATORS.composer, {
    includeLabel: true,
    includePlaceholder: true,
  });
  if (match) {
    return match.locator;
  }
  if (typeof page.locator === 'function') {
    const fallback = await collectVisibleMatches(page.locator(COMPOSER_FALLBACK_SELECTOR));
    if (fallback.length > 0) {
      return fallback[0];
    }
  }
  return null;
}

/**
 * Gemini restores the previous prompt draft and tool chip into a "new" chat.
 * Clear them so the target tool is attached to this generation, not a stale draft state.
 */
async function clearComposerDraft(page) {
  const composer = await findComposer(page);
  if (composer) {
    const text = await readText(composer);
    if (text.trim().length > 0 && typeof composer.fill === 'function') {
      await composer.fill('');
    }
  }

  for (let i = 0; i < 3; i += 1) {
    const chip = await findByRolesAndNames(page, ['button'], ['取消选择', 'Deselect', 'Remove tool'], {
      includeLabel: true,
    });
    if (!chip || (await isDisabled(chip.locator))) {
      return;
    }
    await chip.locator.click();
    await pollUntil(500, 100, async () => {
      const remaining = await findByRolesAndNames(page, ['button'], ['取消选择', 'Deselect', 'Remove tool'], {
        includeLabel: true,
      });
      return !remaining;
    });
  }
}

async function readPageBodyText(page) {
  if (typeof page.locator !== 'function') {
    return '';
  }
  const bodyLoc = page.locator('body');
  if ((await safeCount(bodyLoc)) === 0) {
    return '';
  }
  return readText(getElementAt(bodyLoc, 0));
}

async function readAccountHint(page) {
  const avatarMatch = await findByRolesAndNames(page, ['button', 'link'], LOCATORS.accountAvatar, {
    includeLabel: true,
  });
  if (avatarMatch) {
    const ariaLabel =
      typeof avatarMatch.locator.getAttribute === 'function'
        ? await avatarMatch.locator.getAttribute('aria-label')
        : null;
    const hint = parseAccountHint(ariaLabel || (await readText(avatarMatch.locator)));
    if (hint) {
      return hint;
    }
  }

  if (typeof page.locator === 'function') {
    const fallback = await collectVisibleMatches(
      page.locator('[aria-label*="Google Account" i], [aria-label*="Google 账号"]'),
    );
    for (const item of fallback) {
      const ariaLabel = typeof item.getAttribute === 'function' ? await item.getAttribute('aria-label') : null;
      const hint = parseAccountHint(ariaLabel);
      if (hint) {
        return hint;
      }
    }
  }

  return null;
}

async function probeAuthObservation(page) {
  const url = typeof page.url === 'function' ? page.url() : '';
  const bodyText = await readPageBodyText(page);
  const signInMatch = await findByRolesAndNames(page, ['button', 'link'], LOCATORS.signInIndicators);
  const composer = await findComposer(page);

  return {
    url,
    bodyText,
    hasSignInButton: Boolean(signInMatch),
    hasComposer: Boolean(composer),
  };
}

function resolveNonNegativeMs(value, fallback, label = 'timeoutMs') {
  if (value === undefined) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return num;
}

function resolvePositiveMs(value, fallback, label = 'pollMs') {
  if (value === undefined) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return num;
}

async function pollUntil(timeoutMs, pollMs, checkFn) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await checkFn();
    if (result) {
      return result;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return null;
    }
    await delay(Math.min(pollMs, remaining));
  }
}

/**
 * Inspect the current Gemini page to determine authentication/challenge readiness and visible account hint.
 */
export async function inspectAuthState(page, opts = {}) {
  const loadTimeoutMs = resolveNonNegativeMs(opts?.loadTimeoutMs ?? opts?.settleMs, 10_000, 'loadTimeoutMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 250, 'pollMs');
  const deadline = Date.now() + loadTimeoutMs;

  // Signed-out Gemini also renders a composer, and renders it before the sign-in button. A composer alone is
  // therefore not proof of a session: keep polling until the account avatar or a sign-in control shows up.
  while (true) {
    const obs = await probeAuthObservation(page);
    const state = classifyPageState(obs);
    const onGemini = isGeminiAppUrl(obs.url);

    if (state === 'challenge_required' || !onGemini) {
      return { state, emailHint: null, url: obs.url };
    }

    const emailHint = obs.hasComposer ? await readAccountHint(page) : null;
    if (emailHint && (state === 'ready' || emailHint.includes('@'))) {
      return { state: 'ready', emailHint, url: obs.url };
    }
    if (obs.hasSignInButton) {
      return { state: 'auth_required', emailHint: null, url: obs.url };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { state, emailHint, url: obs.url };
    }
    await delay(Math.min(pollMs, remaining));
  }
}

async function countConversationTurns(page) {
  if (typeof page.locator !== 'function') {
    return 0;
  }
  return safeCount(page.locator(CONVERSATION_TURN_SELECTOR));
}

/**
 * Ensure Gemini is on a clean New Chat before selecting a creation tool or entering a prompt.
 */
export async function ensureNewChat(page, opts = {}) {
  const settleMs = resolveNonNegativeMs(opts?.settleMs, 2000, 'settleMs');
  const loadTimeoutMs = resolveNonNegativeMs(opts?.loadTimeoutMs, 3000, 'loadTimeoutMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 150, 'pollMs');

  const initialClean = isChatClean({
    url: page.url(),
    turnCount: await countConversationTurns(page),
  });
  if (initialClean) {
    return;
  }

  const newChatMatch = await findByRolesAndNames(page, ['button', 'link'], LOCATORS.newChat, {
    includeLabel: true,
  });
  if (newChatMatch && !(await isDisabled(newChatMatch.locator))) {
    await newChatMatch.locator.click();
    const cleaned = await pollUntil(settleMs, pollMs, async () =>
      isChatClean({ url: page.url(), turnCount: await countConversationTurns(page) }),
    );
    if (cleaned) {
      return;
    }
  }

  if (isChatClean({ url: page.url(), turnCount: await countConversationTurns(page) })) {
    return;
  }

  await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded' });
  await pollUntil(
    loadTimeoutMs,
    pollMs,
    async () =>
      isChatClean({ url: page.url(), turnCount: await countConversationTurns(page) }) &&
      Boolean(await findComposer(page)),
  );

  const finalClean = isChatClean({
    url: page.url(),
    turnCount: await countConversationTurns(page),
  });
  if (!finalClean) {
    throw new Error('Failed to reset Gemini to a clean New Chat state');
  }
}

async function findMenuAction(page, names) {
  const strictMenuRoles = ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option'];
  const directMenuMatch = await findByRolesAndNames(page, strictMenuRoles, names, {
    includeText: false,
  });
  if (directMenuMatch) {
    return directMenuMatch;
  }

  if (typeof page.locator === 'function') {
    const containers = await collectVisibleMatches(page.locator(MENU_CONTAINER_SELECTOR));
    for (const container of containers) {
      const scopedMatch = await findByRolesAndNames(container, [...strictMenuRoles, 'button'], names, {
        includeText: true,
      });
      if (scopedMatch) {
        return scopedMatch;
      }
    }
  }

  return null;
}

async function getElementSignature(item) {
  const role = typeof item.getAttribute === 'function' ? await item.getAttribute('role') : null;
  const ariaLabel = typeof item.getAttribute === 'function' ? await item.getAttribute('aria-label') : null;
  const text = await readText(item);
  return `${String(role || '').trim().toLowerCase()}|${String(ariaLabel || '').trim().toLowerCase()}|${String(text || '').trim().toLowerCase()}`;
}

async function collectSuggestionSignatureCounts(page) {
  const counts = new Map();
  if (typeof page.locator !== 'function') {
    return counts;
  }
  const matches = await collectVisibleMatches(page.locator(SUGGESTION_ITEM_SELECTOR));
  for (const item of matches) {
    const sig = await getElementSignature(item);
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  return counts;
}

async function isInsideSuggestionContainer(item, localSuggestionCounts) {
  let matchedByXpath = false;
  if (typeof item.locator === 'function') {
    if ((await safeCount(item.locator(SUGGESTION_ANCESTOR_XPATH))) > 0) {
      matchedByXpath = true;
    }
  }
  if (localSuggestionCounts && localSuggestionCounts.size > 0) {
    const sig = await getElementSignature(item);
    const count = localSuggestionCounts.get(sig) ?? 0;
    if (count > 0) {
      localSuggestionCounts.set(sig, count - 1);
      return true;
    }
  }
  return matchedByXpath;
}

async function findActiveToolChip(page, target) {
  const targetLabels = LOCATORS.targetTools[target] ?? [];
  const chipLabels = [...targetLabels, '取消选择', 'Deselect', 'Remove tool'];
  const excludedToolsButtonLabels = new Set(LOCATORS.toolsMenuButton.map((l) => l.toLowerCase()));

  let scopes = [page];
  let scopedToComposer = false;
  if (typeof page.locator === 'function') {
    const composerWrappers = await collectVisibleMatches(page.locator(COMPOSER_CONTAINER_SELECTOR));
    if (composerWrappers.length > 0) {
      scopes = composerWrappers;
      scopedToComposer = true;
    }
  }

  const suggestionCounts = scopedToComposer ? null : await collectSuggestionSignatureCounts(page);

  const checkCandidates = async (loc, matchedName, { requireLabelMatch = false } = {}) => {
    const matches = await collectVisibleMatches(loc);
    const localSuggestionCounts = suggestionCounts ? new Map(suggestionCounts) : null;
    for (const item of matches) {
      const role = typeof item.getAttribute === 'function' ? await item.getAttribute('role') : null;
      if (role && ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option'].includes(role)) {
        continue;
      }
      const ariaLabel = typeof item.getAttribute === 'function' ? await item.getAttribute('aria-label') : null;
      const text = await readText(item);
      const effectiveLabel = String(ariaLabel || text || matchedName || '').trim().toLowerCase();
      if (effectiveLabel && excludedToolsButtonLabels.has(effectiveLabel)) {
        continue;
      }
      if (!scopedToComposer && (await isInsideSuggestionContainer(item, localSuggestionCounts))) {
        continue;
      }
      if (requireLabelMatch) {
        const combined = `${ariaLabel || ''} ${text}`.toLowerCase();
        if (!includesAny(combined, chipLabels)) {
          continue;
        }
      }
      return true;
    }
    return false;
  };

  for (const scope of scopes) {
    for (const exact of [true, false]) {
      for (const label of chipLabels) {
        if (!exact && label.length <= 1) continue;
        if (typeof scope.getByRole === 'function') {
          for (const role of ['button', 'status']) {
            if (await checkCandidates(scope.getByRole(role, { name: label, exact }), label)) {
              return true;
            }
          }
        }
        if (typeof scope.getByLabel === 'function') {
          if (await checkCandidates(scope.getByLabel(label, { exact }), label)) {
            return true;
          }
        }
      }
    }
  }

  for (const scope of scopes) {
    if (typeof scope.locator !== 'function') {
      continue;
    }
    const chipLoc = scope.locator(
      '[aria-pressed="true"], [data-testid*="tool-chip" i], [data-test-id*="tool-chip" i], [data-testid*="chip" i]',
    );
    if (await checkCandidates(chipLoc, '', { requireLabelMatch: true })) {
      return true;
    }
  }

  return false;
}

/**
 * First use of a creation tool can show a promo dialog whose backdrop blocks the composer.
 * Return its primary dismiss/start button when present.
 */
async function findToolIntroDismissButton(page) {
  if (typeof page.getByRole !== 'function') {
    return null;
  }
  const dialogs = await collectVisibleMatches(page.getByRole('dialog'));
  for (const dialog of dialogs) {
    const match = await findByRolesAndNames(dialog, ['button'], TOOL_INTRO_DISMISS_LABELS);
    if (match && !(await isDisabled(match.locator))) {
      return match.locator;
    }
  }
  return null;
}

/**
 * Dismiss first-use creation-tool promo dialogs and wait until their backdrop is gone.
 * Polls for up to `timeoutMs` in case the dialog mounts shortly after the tool click.
 */
async function dismissToolIntroDialogs(page, opts = {}) {
  const timeoutMs = resolveNonNegativeMs(opts?.timeoutMs, 0, 'timeoutMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 100, 'pollMs');
  const deadline = Date.now() + timeoutMs;
  let dismissed = false;

  while (true) {
    const dismiss = await findToolIntroDismissButton(page);
    if (!dismiss) {
      if (dismissed || Date.now() >= deadline) {
        return dismissed;
      }
      await delay(pollMs);
      continue;
    }

    await dismiss.click();
    dismissed = true;
    const closed = await pollUntil(2000, pollMs, async () => !(await findToolIntroDismissButton(page)));
    if (!closed) {
      return dismissed;
    }
  }
}

/**
 * Signed-out Gemini shows every creation tool greyed out; report that as a login problem, not a missing tool.
 */
async function disabledToolFailure(page, error) {
  const { state } = await inspectAuthState(page, { loadTimeoutMs: 0 });
  return state === 'auth_required'
    ? { ok: false, status: 'auth_required', error: `${error} The Gemini page is signed out.` }
    : { ok: false, status: 'tool_unavailable', error };
}

/**
 * Open the composer `+` / Tools menu, select the target media creation tool (checking `More tools` if needed),
 * and verify the active tool chip appears before touching the composer.
 */
export async function selectCreationTool(page, target, opts = {}) {
  const targetNames = LOCATORS.targetTools[target];
  if (!targetNames) {
    throw new Error(`Invalid target "${target}"`);
  }
  const settleMs = resolveNonNegativeMs(opts?.settleMs, 1500, 'settleMs');
  const menuTimeoutMs = resolveNonNegativeMs(opts?.menuTimeoutMs ?? settleMs, 1500, 'menuTimeoutMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 100, 'pollMs');

  await clearComposerDraft(page);

  const toolsButtonMatch = await findByRolesAndNames(page, ['button'], LOCATORS.toolsMenuButton, {
    includeLabel: true,
  });
  if (!toolsButtonMatch || (await isDisabled(toolsButtonMatch.locator))) {
    return {
      ok: false,
      status: 'ui_changed',
      error: 'Could not find an enabled Gemini composer tools (+) button.',
    };
  }

  await toolsButtonMatch.locator.click();

  const firstMenuMatch = await pollUntil(menuTimeoutMs, pollMs, async () => {
    const direct = await findMenuAction(page, targetNames);
    if (direct) {
      return { kind: 'target', match: direct };
    }
    const more = await findMenuAction(page, LOCATORS.moreTools);
    if (more) {
      return { kind: 'more', match: more };
    }
    return null;
  });

  let toolMatch = firstMenuMatch?.kind === 'target' ? firstMenuMatch.match : null;

  if (!toolMatch) {
    const moreToolsMatch = firstMenuMatch?.kind === 'more' ? firstMenuMatch.match : null;
    if (!moreToolsMatch) {
      return {
        ok: false,
        status: 'tool_unavailable',
        error: `Creation tool for "${target}" is not present in the Gemini tools menu.`,
      };
    }
    if (await isDisabled(moreToolsMatch.locator)) {
      return disabledToolFailure(
        page,
        `More tools menu is disabled; creation tool for "${target}" is unavailable.`,
      );
    }

    // Gemini expands this submenu on hover, and a click on the expanded item closes it again.
    const moreTools = moreToolsMatch.locator;
    if (typeof moreTools.hover === 'function') {
      await moreTools.hover();
      toolMatch = await pollUntil(Math.min(menuTimeoutMs, 600), pollMs, () => findMenuAction(page, targetNames));
    }
    if (!toolMatch) {
      if ((await moreTools.getAttribute('aria-expanded')) !== 'true') {
        await moreTools.click();
      }
      toolMatch = await pollUntil(menuTimeoutMs, pollMs, () => findMenuAction(page, targetNames));
    }
    if (!toolMatch) {
      return {
        ok: false,
        status: 'tool_unavailable',
        error: `Creation tool for "${target}" is not present in More tools.`,
      };
    }
  }

  if (await isDisabled(toolMatch.locator)) {
    return disabledToolFailure(
      page,
      `Creation tool "${toolMatch.matchedLabel}" for "${target}" is disabled.`,
    );
  }

  await toolMatch.locator.click();

  // Selecting video/music for the first time shows a promo dialog over the composer.
  await dismissToolIntroDialogs(page, { timeoutMs: settleMs, pollMs });

  if (await pollUntil(settleMs, pollMs, () => findActiveToolChip(page, target))) {
    return { ok: true };
  }

  return {
    ok: false,
    status: 'ui_changed',
    error: `Clicked "${toolMatch.matchedLabel}" for "${target}", but the active tool chip did not appear in the composer.`,
  };
}

/**
 * Fill the Gemini composer with the exact caller-supplied prompt and submit it without modification.
 */
export async function submitVerbatimPrompt(page, prompt, opts = {}) {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('Prompt must be a non-empty string');
  }
  const settleMs = resolveNonNegativeMs(opts?.settleMs, 1000, 'settleMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 100, 'pollMs');

  const composer = await findComposer(page);
  if (!composer) {
    throw new Error('Gemini prompt composer could not be found');
  }

  await composer.fill(prompt);

  if (typeof composer.inputValue === 'function') {
    try {
      const actualValue = await composer.inputValue();
      if (actualValue.replace(/\r\n/g, '\n') !== prompt.replace(/\r\n/g, '\n')) {
        throw new Error('Composer value deviated from verbatim prompt');
      }
    } catch (err) {
      // Contenteditable elements throw on inputValue(); keep non-empty check and rethrow actual mismatch errors.
      if (err && /deviated from verbatim prompt/i.test(err.message)) {
        throw err;
      }
    }
  }

  const readySendButton = await pollUntil(settleMs, pollMs, async () => {
    const sendMatch = await findByRolesAndNames(page, ['button'], LOCATORS.sendButton, {
      includeLabel: true,
    });
    if (sendMatch && !(await isDisabled(sendMatch.locator))) {
      return sendMatch.locator;
    }
    return null;
  });
  if (readySendButton) {
    try {
      await readySendButton.click();
    } catch (err) {
      // A late first-use promo dialog can cover the Send button; clear it and retry once.
      const dismissed = await dismissToolIntroDialogs(page, { timeoutMs: 1000, pollMs });
      if (!dismissed) {
        throw err;
      }
      const retryMatch = await findByRolesAndNames(page, ['button'], LOCATORS.sendButton, {
        includeLabel: true,
      });
      if (!retryMatch || (await isDisabled(retryMatch.locator))) {
        throw err;
      }
      await retryMatch.locator.click();
    }
    return;
  }

  if (typeof composer.press === 'function') {
    await composer.press('Enter');
    return;
  }

  throw new Error('Gemini Send button could not be found or enabled');
}

async function getLatestModelTurn(page) {
  if (typeof page.locator !== 'function') {
    return null;
  }
  for (const selector of MODEL_TURN_SELECTORS) {
    const turns = page.locator(selector);
    const count = await safeCount(turns);
    if (count > 0) {
      return typeof turns.last === 'function' ? turns.last() : getElementAt(turns, count - 1);
    }
  }
  return null;
}

async function filterEnabledButtons(loc) {
  const matches = await collectVisibleMatches(loc);
  const enabled = [];
  for (const btn of matches) {
    if (!(await isDisabled(btn))) {
      enabled.push(btn);
    }
  }
  return enabled;
}

async function findDownloadButtons(page) {
  const latestTurn = await getLatestModelTurn(page);
  const scope = latestTurn ?? page;

  const isFullSizeLabel = (l) => l.includes('完整') || l.toLowerCase().includes('full');
  const fullSizeLabels = LOCATORS.downloadButton.filter(isFullSizeLabel);
  const genericLabels = LOCATORS.downloadButton.filter((l) => !isFullSizeLabel(l));

  if (typeof scope.getByRole === 'function') {
    for (const group of [fullSizeLabels, genericLabels]) {
      if (group.length === 0) continue;
      const groupRe = new RegExp(group.map(escapeRegExp).join('|'), 'i');
      const regexMatches = await filterEnabledButtons(scope.getByRole('button', { name: groupRe }));
      if (regexMatches.length > 0) {
        return regexMatches;
      }
    }
  }

  for (const label of LOCATORS.downloadButton) {
    for (const role of ['button', 'link']) {
      if (typeof scope.getByRole !== 'function') continue;
      const enabled = await filterEnabledButtons(scope.getByRole(role, { name: label }));
      if (enabled.length > 0) {
        return enabled;
      }
    }
  }

  return [];
}

/**
 * Music and video downloads open a format menu (video vs audio-only) instead of downloading immediately.
 */
async function findDownloadFormatItem(page, target) {
  const labels = DOWNLOAD_FORMAT_LABELS[target] ?? [];
  if (labels.length === 0 || typeof page.locator !== 'function') {
    return null;
  }
  const containers = await collectVisibleMatches(page.locator(MENU_CONTAINER_SELECTOR));
  for (const container of containers) {
    const match = await findByRolesAndNames(container, ['menuitem', 'button'], labels);
    if (match && !(await isDisabled(match.locator))) {
      return match.locator;
    }
  }
  return null;
}

async function detectGeneratedMedia(page, target, latestTurn, hasDownloadButton = false) {
  const scope = latestTurn ?? page;
  if (typeof scope.locator !== 'function') {
    return false;
  }

  let selector;
  if (target === 'image') {
    selector =
      latestTurn && hasDownloadButton ? `${IMAGE_MEDIA_SELECTOR}, img` : IMAGE_MEDIA_SELECTOR;
  } else if (target === 'video') {
    selector = VIDEO_MEDIA_SELECTOR;
  } else {
    selector =
      latestTurn && hasDownloadButton
        ? `${MUSIC_MEDIA_SELECTOR}, button[aria-label*="Play" i], button[aria-label*="播放"]`
        : MUSIC_MEDIA_SELECTOR;
  }

  // Generated media can be lazy-loaded: the <img> exists but has zero height until its turn is scrolled
  // into view. When the native download button is present, treat a matching media node as present even
  // if Playwright currently reports it as not visible.
  if (latestTurn && hasDownloadButton) {
    const presentCount = await safeCount(scope.locator(selector));
    if (presentCount > 0) {
      return true;
    }
  }

  const matches = await collectVisibleMatches(scope.locator(selector));
  return matches.length > 0;
}

// Every live turn starts with a visually hidden "Gemini said" heading, present before any content arrives.
const REPLY_LABEL_RE = /^\s*Gemini\s*(?:说|said)\s*[:：]?\s*(?:\n|$)/i;
// Rendered under a turn only once Gemini has finished responding.
const TURN_COMPLETE_SELECTOR = 'message-actions, .response-footer.complete';

async function observeGenerationState(page, target) {
  const stopMatch = await findByRolesAndNames(page, ['button'], LOCATORS.stopButton, {
    includeLabel: true,
  });
  const latestTurn = await getLatestModelTurn(page);
  const replyText = latestTurn ? (await readText(latestTurn)).replace(REPLY_LABEL_RE, '').trim() : '';
  const isComplete =
    typeof latestTurn?.locator === 'function' &&
    (await collectVisibleMatches(latestTurn.locator(TURN_COMPLETE_SELECTOR))).length > 0;
  // A finished error turn can leave the composer's Stop button visible; completion wins.
  const isGenerating = Boolean(stopMatch) && !isComplete;
  let downloadButtons = await findDownloadButtons(page);
  let hasDownloadButton = downloadButtons.length > 0;
  let hasMedia = await detectGeneratedMedia(page, target, latestTurn, hasDownloadButton);

  // A completed turn can render its caption before the lazily loaded image. While media is missing,
  // scroll the turn into view so the browser loads the blob image and reveals its native download button.
  if (isComplete && !hasMedia && latestTurn && typeof latestTurn.scrollIntoViewIfNeeded === 'function') {
    try {
      await latestTurn.scrollIntoViewIfNeeded({ timeout: 2000 });
      await delay(120);
    } catch {
      // Best-effort only; the count-based media check below still applies.
    }
    downloadButtons = await findDownloadButtons(page);
    hasDownloadButton = downloadButtons.length > 0;
    hasMedia = await detectGeneratedMedia(page, target, latestTurn, hasDownloadButton);
  }
  const composer = await findComposer(page);
  const composerText = composer ? (await readText(composer)).trim() : '';

  return {
    isGenerating,
    isComplete,
    replyText,
    hasMedia,
    hasDownloadButton,
    composerHasText: composerText.length > 0,
  };
}

/**
 * Poll read-only UI state until generated media + download button appear, refusal/quota occurs,
 * text-only response completes, or timeout expires.
 */
export async function waitForGenerationResult(page, opts) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Options object is required');
  }
  const {
    target,
    timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
    pollMs = DEFAULT_POLL_MS,
    textOnlyGraceMs = 8000,
  } = opts;
  if (!LOCATORS.targetTools[target]) {
    throw new Error(`Invalid target "${target}"`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`Invalid pollMs: ${pollMs}`);
  }
  const textOnlyGrace = Number.isFinite(Number(textOnlyGraceMs))
    ? Math.max(0, Number(textOnlyGraceMs))
    : 8000;

  const deadline = Date.now() + timeoutMs;
  let lastReplyText = '';
  let lastChatUrl = '';
  let sawChatUrl = false;
  let leftConversationConfirms = 0;
  let stuckConfirms = 0;
  let textOnlySince = 0;
  const chatUrlRe = /\/app\/[A-Za-z0-9_-]+/i;
  const startedAt = Date.now();
  const fastPollUntil = startedAt + 2000;

  while (true) {
    const obs = await observeGenerationState(page, target);
    if (obs.replyText) {
      lastReplyText = obs.replyText;
    }

    const outcome = classifyResponseOutcome(obs);
    const currentUrl = typeof page.url === 'function' ? page.url() : '';
    const onConversationPage = chatUrlRe.test(currentUrl);
    if (onConversationPage) {
      lastChatUrl = currentUrl;
      sawChatUrl = true;
      leftConversationConfirms = 0;
    }
    const chatUrl = lastChatUrl || currentUrl;

    if (outcome === 'ready') {
      return {
        status: 'ready',
        replyText: obs.replyText,
        chatUrl,
      };
    }

    if (outcome === 'policy_refused') {
      return {
        status: 'policy_refused',
        replyText: obs.replyText,
        chatUrl,
        error: obs.replyText || 'Gemini refused generation due to safety/content policy.',
      };
    }

    if (outcome === 'quota_exceeded') {
      return {
        status: 'quota_exceeded',
        replyText: obs.replyText,
        chatUrl,
        error: obs.replyText || 'Gemini quota or rate limit reached.',
      };
    }

    if (outcome === 'transient_error') {
      return {
        status: 'error',
        replyText: obs.replyText,
        chatUrl,
        retryable: true,
        error: obs.replyText || 'Gemini reported an error while generating.',
      };
    }

    if (outcome === 'text_only' && obs.isComplete && obs.replyText.length > 0 && !obs.hasMedia) {
      if (textOnlySince === 0) {
        textOnlySince = Date.now();
      }
      if (Date.now() - textOnlySince >= textOnlyGrace || deadline - Date.now() <= 0) {
        return {
          status: 'error',
          replyText: obs.replyText,
          chatUrl,
          error: 'Gemini returned a text-only response without generated media.',
        };
      }
    } else {
      textOnlySince = 0;
    }

    // Gemini sometimes abandons a failed turn by returning to the tool landing page (/app).
    if (sawChatUrl && !onConversationPage && !obs.isGenerating && !obs.hasMedia && obs.replyText.length === 0) {
      leftConversationConfirms += 1;
      if (leftConversationConfirms >= 2) {
        return {
          status: 'error',
          replyText: lastReplyText,
          chatUrl,
          retryable: true,
          error: 'Gemini left the conversation before producing media; the generation was abandoned.',
        };
      }
    } else if (onConversationPage) {
      leftConversationConfirms = 0;
    }

    // Gemini can fail and return to /app so fast that no poll sees the chat URL.
    // A prompt left in the composer with no turn at all means the generation never started.
    const elapsedMs = Date.now() - startedAt;
    if (
      !sawChatUrl &&
      !obs.isGenerating &&
      !obs.hasMedia &&
      obs.replyText.length === 0 &&
      obs.composerHasText &&
      elapsedMs > 5_000
    ) {
      stuckConfirms += 1;
      if (stuckConfirms >= 2) {
        return {
          status: 'error',
          replyText: '',
          chatUrl,
          retryable: true,
          error: 'Gemini did not start the generation; the prompt is still in the composer.',
        };
      }
    } else if (!onConversationPage) {
      stuckConfirms = 0;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        status: 'timeout',
        replyText: lastReplyText,
        chatUrl,
        error: `Timed out after ${timeoutMs}ms waiting for ${target} generation.`,
      };
    }

    // Poll quickly right after submission to catch short-lived /app/<chatId> URLs.
    const fastPollMs = Date.now() < fastPollUntil ? Math.min(pollMs, 100) : pollMs;
    await delay(Math.min(fastPollMs, remainingMs));
  }
}

function deduplicateFilenames(filenames) {
  const counts = new Map();
  for (const name of filenames) {
    const base = path.basename(name);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }

  const seen = new Map();
  return filenames.map((name) => {
    const base = path.basename(name);
    if ((counts.get(base) ?? 0) <= 1) {
      return base;
    }
    const idx = (seen.get(base) ?? 0) + 1;
    seen.set(base, idx);
    const parsed = path.parse(base);
    return `${parsed.name}-${idx}${parsed.ext}`;
  });
}

/**
 * Click one native download control and follow the format submenu when Gemini shows one.
 *
 * `isDownloadStarted` lets the download backend report that the click already began a download,
 * so a plain click is not mistaken for a format menu that never appears.
 */
export async function clickNativeDownloadControl(page, button, target, opts = {}) {
  const menuTimeoutMs = resolveNonNegativeMs(opts?.menuTimeoutMs, 2000, 'menuTimeoutMs');
  const pollMs = resolvePositiveMs(opts?.pollMs, 100, 'pollMs');
  const isDownloadStarted =
    typeof opts?.isDownloadStarted === 'function' ? opts.isDownloadStarted : () => false;

  await button.click();
  const formatItem = await pollUntil(menuTimeoutMs, pollMs, () =>
    isDownloadStarted() ? null : findDownloadFormatItem(page, target),
  );
  if (formatItem) {
    await formatItem.click();
  }
}

/**
 * Default download backend: Playwright's `download` event for a browser this process launched.
 */
async function playwrightStartDownload(page, button, ctx) {
  const downloadPromise = page.waitForEvent('download', { timeout: ctx.timeoutMs });
  downloadPromise.catch(() => {});
  let downloadStarted = false;
  downloadPromise.then(
    () => {
      downloadStarted = true;
    },
    () => {
      downloadStarted = true;
    },
  );
  await ctx.clickControl(() => downloadStarted);
  const download = await downloadPromise;
  if (typeof download.failure === 'function') {
    const failure = await download.failure();
    if (failure) {
      throw new Error(`Browser download failed: ${failure}`);
    }
  }
  const suggested = typeof download.suggestedFilename === 'function' ? download.suggestedFilename() : '';
  return {
    suggestedFilename: suggested,
    saveAs: (dest) => download.saveAs(dest),
  };
}

/**
 * Click native Gemini download buttons, save the media to resolved paths, and validate every saved
 * file is non-empty (`sizeBytes > 0`).
 *
 * `opts.startDownload(page, button, { target, timeoutMs, clickControl })` may replace the download
 * transport (for example the CDP session used on an attached Chrome) while sharing button discovery,
 * format-menu handling, destination naming, de-duplication, and 0-byte rejection.
 */
export async function downloadGeneratedMedia(page, opts) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Options object is required');
  }
  const { target, outputDir, output, cwd, now, timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS } = opts;
  if (!LOCATORS.targetTools[target]) {
    throw new Error(`Invalid target "${target}"`);
  }
  const startDownload =
    typeof opts.startDownload === 'function' ? opts.startDownload : playwrightStartDownload;

  const buttons = await findDownloadButtons(page);
  if (buttons.length === 0) {
    throw new Error('No download button found for generated media');
  }

  const downloads = [];
  for (const button of buttons) {
    const download = await startDownload(page, button, {
      target,
      timeoutMs,
      clickControl: (isDownloadStarted) =>
        clickNativeDownloadControl(page, button, target, { isDownloadStarted }),
    });
    downloads.push(download);
  }

  const fallbackName = DEFAULT_FILENAME_BY_TARGET[target];
  const rawNames = downloads.map((dl) => {
    const suggested = typeof dl?.suggestedFilename === 'function' ? dl.suggestedFilename() : dl?.suggestedFilename;
    return typeof suggested === 'string' && suggested.trim().length > 0 ? path.basename(suggested.trim()) : fallbackName;
  });

  const filenames = output !== undefined ? rawNames : deduplicateFilenames(rawNames);
  const destPaths = resolveOutputPaths({
    target,
    outputDir,
    output,
    filenames,
    now,
    cwd,
  });

  const artifacts = [];
  for (let i = 0; i < downloads.length; i += 1) {
    const destPath = path.resolve(destPaths[i]);
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await downloads[i].saveAs(destPath);

    const stat = await fs.promises.stat(destPath);
    if (!stat.isFile() || stat.size <= 0) {
      try {
        await fs.promises.unlink(destPath);
      } catch {
        // Ignore cleanup failure for invalid 0-byte download.
      }
      throw new Error(`Downloaded file is empty (0 bytes): ${destPath}`);
    }

    artifacts.push({
      path: destPath,
      filename: path.basename(destPath),
      mimeType: inferMimeType(destPath),
      sizeBytes: stat.size,
    });
  }

  return artifacts;
}

async function readAriaSnapshotText(page) {
  if (typeof page.ariaSnapshot === 'function') {
    return String((await page.ariaSnapshot()) ?? '');
  }
  if (typeof page.locator === 'function') {
    const body = page.locator('body');
    if (typeof body.ariaSnapshot === 'function') {
      return String((await body.ariaSnapshot()) ?? '');
    }
  }
  if (page.accessibility && typeof page.accessibility.snapshot === 'function') {
    const tree = await page.accessibility.snapshot();
    return `${JSON.stringify(tree, null, 2)}\n`;
  }
  return '';
}

/**
 * Save read-only accessibility snapshot text and a PNG screenshot for troubleshooting UI failures.
 * Never reads or persists cookies or browser storage.
 */
export async function captureDiagnostics(page, diagnosticsDir, tag) {
  if (typeof diagnosticsDir !== 'string' || diagnosticsDir.trim().length === 0) {
    throw new Error('diagnosticsDir must be a non-empty string');
  }

  await fs.promises.mkdir(diagnosticsDir, { recursive: true, mode: 0o700 });
  const safeTag = String(tag || 'diag')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'diag';
  const baseName = `${safeTag}-${Date.now()}`;

  let snapshotPath = path.join(diagnosticsDir, `${baseName}.aria.txt`);
  try {
    const snapshotText = await readAriaSnapshotText(page);
    if (snapshotText.length > 0) {
      await fs.promises.writeFile(snapshotPath, snapshotText, { encoding: 'utf8', mode: 0o600 });
    } else {
      snapshotPath = null;
    }
  } catch {
    snapshotPath = null;
  }

  let screenshotPath = path.join(diagnosticsDir, `${baseName}.png`);
  try {
    if (typeof page.screenshot === 'function') {
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await fs.promises.chmod(screenshotPath, 0o600);
    } else {
      screenshotPath = null;
    }
  } catch {
    screenshotPath = null;
  }

  return {
    snapshotPath,
    screenshotPath,
  };
}
