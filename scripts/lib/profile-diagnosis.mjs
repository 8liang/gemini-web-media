import {
  isProfileInUse as defaultIsProfileInUse,
  readProcessCommandLine as defaultReadProcessCommandLine,
} from './chrome-launcher.mjs';
import { resolveCdpAttachTarget as defaultResolveCdpAttachTarget } from './cdp-session.mjs';
import { verifyCdpProfile as defaultVerifyCdpProfile } from './cdp-endpoint.mjs';

export const PROFILE_DIAGNOSIS_TIMEOUT_MS = 3000;
export const CHROME_MCP_DEFAULT_CDP_PORT = 9333;
const TIMED_OUT = Symbol('profile-diagnosis-timeout');

function normalizePid(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function normalizeTimeout(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : PROFILE_DIAGNOSIS_TIMEOUT_MS;
}

function retryLabel(command, account) {
  if (command === 'auth login') {
    return account ? `\`auth login --account ${account}\`` : '`auth login`';
  }
  if (command === 'auth status') {
    return account ? `\`auth status --account ${account}\`` : '`auth status`';
  }
  return command === 'recover' ? 'recover' : 'generate';
}

/**
 * Explain why the profile is busy without overclaiming what the holder is.
 * Only a verified CDP-owned Chrome is described as this account's own browser.
 */
function unverifiedHolderDetail(attach) {
  switch (attach?.reason) {
    case 'no-debugging-port':
      return 'that Chrome was not started with --remote-debugging-port, so it has no usable CDP endpoint';
    case 'verification-failed':
      return attach.port
        ? `CDP port ${attach.port} could not be verified as this profile's Chrome`
        : "its CDP endpoint could not be verified as this profile's Chrome";
    case 'unreadable-command-line':
      return "that Chrome's command line could not be read, so its CDP endpoint is unknown";
    default:
      return 'no verified CDP endpoint was found for that Chrome';
  }
}

function verifiedDiagnosis({ profileDir, pid, port, command, account, target }) {
  const owner =
    `Chrome profile "${profileDir}" is in use by PID ${pid}, ` +
    `which is this same account's Chrome on CDP port ${port}.`;
  const error =
    `Chrome profile is already in use by this same account's Chrome (PID ${pid}, CDP port ${port}).`;

  if (command === 'auth login') {
    return {
      actionRequired:
        `${owner} Sign in directly in that open Chrome window, ` +
        `or close it and retry ${retryLabel(command, account)}.`,
      error,
    };
  }

  if (command === 'auth status') {
    return {
      actionRequired:
        `${owner} Check the sign-in directly in that open Chrome window, ` +
        `or close it and retry ${retryLabel(command, account)}.`,
      error,
    };
  }

  if (command === 'recover') {
    return {
      actionRequired:
        `${owner} Retry recover: it attaches to that Chrome over CDP instead of launching a new one. ` +
        'If it keeps failing, close that Chrome window and retry.',
      error,
    };
  }

  let mcpGuidance =
    'Continue with backend=chrome-mcp, which drives that window (see references/backend-chrome-mcp.md).';
  if (port !== CHROME_MCP_DEFAULT_CDP_PORT) {
    mcpGuidance +=
      ` The chrome-mcp server defaults to port ${CHROME_MCP_DEFAULT_CDP_PORT}, ` +
      `so set GEMINI_CHROME_CDP_PORT=${port} for it.`;
  }
  const recoverAccount = account ? ` --account ${account}` : '';
  return {
    actionRequired:
      `${owner} ${mcpGuidance} If the media was already generated in a chat, run ` +
      `\`recover --chat-url <url> --target ${target ?? '<target>'}${recoverAccount}\` ` +
      'to download it through that open Chrome. Otherwise close that Chrome window and retry the CLI.',
    error,
  };
}

function unverifiedDiagnosis({ profileDir, pid, attach, command, account }) {
  const holder = pid ? `PID ${pid}` : 'another instance';
  const detail = pid
    ? `, but ${unverifiedHolderDetail(attach)}`
    : ', but no live holder PID could be determined';
  return {
    actionRequired:
      `Chrome profile "${profileDir}" is in use by ${holder}${detail}. ` +
      `Close that Chrome window and retry ${retryLabel(command, account)}.`,
    error: `Chrome profile is already in use by another instance${pid ? ` (PID ${pid})` : ''}.`,
  };
}

/**
 * Diagnose the Chrome that holds `profileDir` and return user-facing `{ actionRequired, error }`.
 *
 * Reuses `resolveCdpAttachTarget`, so "same account" is only claimed when the holder's CDP endpoint
 * is verified to belong to this profile. The lookup is best-effort and time-bounded; any failure
 * falls back to the plain close-and-retry guidance. It never launches, closes, or attaches to a browser.
 */
export async function diagnoseProfileInUse(profileDir, opts = {}) {
  const command = typeof opts?.command === 'string' ? opts.command : 'generate';
  const account =
    typeof opts?.account === 'string' && opts.account.length > 0 ? opts.account : null;
  const target = typeof opts?.target === 'string' && opts.target.length > 0 ? opts.target : null;
  const deps = opts?.deps ?? {};
  const timeoutMs = normalizeTimeout(opts?.timeoutMs ?? deps?.profileDiagnosisTimeoutMs);

  let ownerPid = normalizePid(opts?.pid);
  let attach = null;
  let timer = null;

  try {
    const work = (async () => {
      if (!ownerPid) {
        const isInUse = deps?.isProfileInUse ?? defaultIsProfileInUse;
        const state = await isInUse(profileDir);
        ownerPid = normalizePid(state?.pid);
        if (!state?.inUse || !ownerPid) {
          return null;
        }
      }
      const resolveAttach = deps?.resolveCdpAttachTarget ?? defaultResolveCdpAttachTarget;
      return resolveAttach(profileDir, {
        ownerPid,
        readProcessCommandLine: deps?.readProcessCommandLine ?? defaultReadProcessCommandLine,
        verifyCdpProfile: deps?.verifyCdpProfile ?? defaultVerifyCdpProfile,
      });
    })();

    const result = await Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      }),
    ]);
    if (result !== TIMED_OUT) {
      attach = result;
    }
  } catch {
    // Diagnosis is best-effort; fall back to the generic close-and-retry guidance.
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  if (attach?.ok) {
    const port = Number.isInteger(attach.port) ? attach.port : null;
    const pid = normalizePid(attach.ownerPid) ?? ownerPid;
    if (port && pid) {
      return verifiedDiagnosis({ profileDir, pid, port, command, account, target });
    }
  }

  return unverifiedDiagnosis({ profileDir, pid: ownerPid, attach, command, account });
}
