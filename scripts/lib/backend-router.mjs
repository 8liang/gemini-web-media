import { VALID_BACKENDS } from './constants.mjs';

const EXPLICIT_BACKEND_CHECKS = Object.freeze({
  playwright: {
    isAvailable: ({ playwrightReady }) => Boolean(playwrightReady),
    unavailableError: 'Requested backend "playwright" is not available (Playwright or Google Chrome missing).',
  },
  't3-preview': {
    isAvailable: ({ hasT3Preview }) => Boolean(hasT3Preview),
    unavailableError: 'Requested backend "t3-preview" is not available in the current environment.',
  },
  'chrome-mcp': {
    isAvailable: ({ hasChromeMcp }) => Boolean(hasChromeMcp),
    unavailableError: 'Requested backend "chrome-mcp" is not available in the current environment.',
  },
});

function errorResult(error) {
  return { ok: false, status: 'error', error };
}

/**
 * Deterministically resolve which browser backend to use for Gemini web media generation.
 * Explicit non-"auto" backends never fall back silently when unavailable.
 */
export function resolveBackend(input) {
  if (!input || typeof input !== 'object') {
    return errorResult('Invalid backend router input: expected an object.');
  }

  const {
    requestedBackend,
    playwrightReady = false,
    savedAccountsCount = 0,
    hasT3Preview = false,
    hasChromeMcp = false,
  } = input;

  const requested = requestedBackend === undefined ? 'auto' : requestedBackend;
  if (typeof requested !== 'string' || !VALID_BACKENDS.includes(requested)) {
    return errorResult(
      `Unknown backend "${String(requested)}". Valid backends: ${VALID_BACKENDS.join(', ')}.`,
    );
  }

  if (requested !== 'auto') {
    const spec = EXPLICIT_BACKEND_CHECKS[requested];
    if (!spec.isAvailable({ playwrightReady, hasT3Preview, hasChromeMcp })) {
      return errorResult(spec.unavailableError);
    }
    return {
      ok: true,
      backend: requested,
      reason: `Explicitly requested backend "${requested}" is available.`,
    };
  }

  const hasSavedAccounts = Number.isFinite(savedAccountsCount) && savedAccountsCount > 0;
  if (playwrightReady && hasSavedAccounts) {
    return {
      ok: true,
      backend: 'playwright',
      reason: 'Playwright is ready and at least one saved account profile exists.',
    };
  }

  if (hasT3Preview) {
    return {
      ok: true,
      backend: 't3-preview',
      reason: 'No saved Playwright account profiles; T3 preview browser tools are available.',
    };
  }

  if (hasChromeMcp) {
    return {
      ok: true,
      backend: 'chrome-mcp',
      reason: 'No saved Playwright account profiles or T3 preview tools; Chrome MCP tools are available.',
    };
  }

  if (playwrightReady) {
    return {
      ok: true,
      backend: 'playwright',
      reason: 'Playwright is ready with no saved accounts; proceed to auth login handoff.',
    };
  }

  return errorResult(
    'No browser backend available: Playwright is not ready, and neither T3 preview nor Chrome MCP tools are available.',
  );
}
