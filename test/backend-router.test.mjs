import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBackend } from '../scripts/lib/backend-router.mjs';

test('auto backend prioritizes saved playwright -> t3-preview -> chrome-mcp -> playwright fallback', () => {
  const step1 = resolveBackend({ playwrightReady: true, savedAccountsCount: 1, hasT3Preview: true, hasChromeMcp: true });
  assert.equal(step1.ok, true);
  assert.equal(step1.backend, 'playwright');
  assert.equal(typeof step1.reason, 'string');
  assert.ok(step1.reason.length > 0);

  const step2 = resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: true, hasChromeMcp: true });
  assert.equal(step2.ok, true);
  assert.equal(step2.backend, 't3-preview');
  assert.ok(step2.reason.length > 0);

  const step3 = resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: true });
  assert.equal(step3.ok, true);
  assert.equal(step3.backend, 'chrome-mcp');
  assert.ok(step3.reason.length > 0);

  const step4 = resolveBackend({ playwrightReady: true, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: false });
  assert.equal(step4.ok, true);
  assert.equal(step4.backend, 'playwright');
  assert.ok(step4.reason.length > 0);

  const noneAvailable = resolveBackend({ playwrightReady: false, savedAccountsCount: 0, hasT3Preview: false, hasChromeMcp: false });
  assert.equal(noneAvailable.ok, false);
  assert.equal(noneAvailable.status, 'error');
  assert.equal(typeof noneAvailable.error, 'string');
  assert.ok(noneAvailable.error.length > 0);
});

test('auto backend ignores savedAccountsCount when playwrightReady is false', () => {
  const t3Fallback = resolveBackend({
    requestedBackend: 'auto',
    playwrightReady: false,
    savedAccountsCount: 2,
    hasT3Preview: true,
    hasChromeMcp: true,
  });
  assert.equal(t3Fallback.ok, true);
  assert.equal(t3Fallback.backend, 't3-preview');

  const mcpFallback = resolveBackend({
    requestedBackend: 'auto',
    playwrightReady: false,
    savedAccountsCount: 2,
    hasT3Preview: false,
    hasChromeMcp: true,
  });
  assert.equal(mcpFallback.ok, true);
  assert.equal(mcpFallback.backend, 'chrome-mcp');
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
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
  }

  for (const badBackend of ['safari', '', null]) {
    const res = resolveBackend({
      requestedBackend: badBackend,
      playwrightReady: true,
      savedAccountsCount: 1,
      hasT3Preview: false,
      hasChromeMcp: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'error');
    assert.ok(res.error.length > 0);
  }
});

test('explicit backend succeeds when available even if others are missing or savedAccountsCount is 0', () => {
  const pw = resolveBackend({
    requestedBackend: 'playwright',
    playwrightReady: true,
    savedAccountsCount: 0,
    hasT3Preview: true,
    hasChromeMcp: true,
  });
  assert.equal(pw.ok, true);
  assert.equal(pw.backend, 'playwright');

  const t3 = resolveBackend({
    requestedBackend: 't3-preview',
    playwrightReady: true,
    savedAccountsCount: 3,
    hasT3Preview: true,
    hasChromeMcp: false,
  });
  assert.equal(t3.ok, true);
  assert.equal(t3.backend, 't3-preview');

  const mcp = resolveBackend({
    requestedBackend: 'chrome-mcp',
    playwrightReady: true,
    savedAccountsCount: 3,
    hasT3Preview: true,
    hasChromeMcp: true,
  });
  assert.equal(mcp.ok, true);
  assert.equal(mcp.backend, 'chrome-mcp');
});

test('handles invalid input objects and non-finite savedAccountsCount safely', () => {
  for (const badInput of [undefined, null, 'playwright']) {
    const res = resolveBackend(badInput);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'error');
    assert.ok(res.error.length > 0);
  }

  const nanCount = resolveBackend({
    playwrightReady: true,
    savedAccountsCount: Number.NaN,
    hasT3Preview: true,
    hasChromeMcp: false,
  });
  assert.equal(nanCount.ok, true);
  assert.equal(nanCount.backend, 't3-preview');
});
