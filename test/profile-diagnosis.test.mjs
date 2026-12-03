import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseProfileInUse } from '../scripts/lib/profile-diagnosis.mjs';

const PROFILE_DIR = '/tmp/gwm-profiles/personal';
const PID = 4242;

function verifiedAttach(port = 9333, ownerPid = PID) {
  return {
    ok: true,
    reason: 'verified',
    port,
    ownerPid,
    commandLine: null,
    verification: null,
    error: null,
  };
}

function unverifiedAttach(reason, overrides = {}) {
  return {
    ok: false,
    reason,
    port: null,
    ownerPid: PID,
    commandLine: null,
    verification: null,
    error: null,
    ...overrides,
  };
}

function depsReturning(attach, calls = []) {
  return {
    resolveCdpAttachTarget: async (profileDir, opts) => {
      calls.push({ profileDir, opts });
      return typeof attach === 'function' ? attach() : attach;
    },
  };
}

test('verified holder on the default port names the SAME account Chrome, PID, port, chrome-mcp, and recover', async () => {
  const calls = [];
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    account: 'personal',
    target: 'image',
    deps: depsReturning(verifiedAttach(9333), calls),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].profileDir, PROFILE_DIR);
  assert.equal(calls[0].opts.ownerPid, PID);

  assert.match(res.actionRequired, /Chrome profile "\/tmp\/gwm-profiles\/personal"/);
  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /same account's Chrome/);
  assert.match(res.actionRequired, /CDP port 9333/);
  assert.match(res.actionRequired, /backend=chrome-mcp/);
  assert.match(res.actionRequired, /references\/backend-chrome-mcp\.md/);
  assert.match(
    res.actionRequired,
    /recover --chat-url <url> --target image --account personal/,
  );
  assert.match(res.actionRequired, /close that Chrome window and retry the CLI/i);
  assert.equal(res.actionRequired.includes('GEMINI_CHROME_CDP_PORT'), false);

  assert.match(res.error, /already in use/i);
  assert.match(res.error, /PID 4242/);
  assert.match(res.error, /CDP port 9333/);
  assert.match(res.error, /same account's Chrome/);
});

test('verified holder on a non-default port asks for GEMINI_CHROME_CDP_PORT', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    account: 'personal',
    target: 'video',
    deps: depsReturning(verifiedAttach(9555)),
  });

  assert.match(res.actionRequired, /CDP port 9555/);
  assert.match(res.actionRequired, /GEMINI_CHROME_CDP_PORT=9555/);
  assert.match(res.actionRequired, /defaults to port 9333/);
  assert.match(
    res.actionRequired,
    /recover --chat-url <url> --target video --account personal/,
  );
});

test('holder without a CDP endpoint is described plainly and never suggests chrome-mcp or recover', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    account: 'personal',
    target: 'image',
    deps: depsReturning(unverifiedAttach('no-debugging-port')),
  });

  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /not started with --remote-debugging-port/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
  assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/i);
  assert.doesNotMatch(res.actionRequired, /recover/i);
  assert.match(res.error, /already in use/i);
  assert.match(res.error, /PID 4242/);
});

test('a mismatched or unverifiable endpoint never claims the same account', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    deps: depsReturning(unverifiedAttach('verification-failed', { port: 9555 })),
  });

  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /CDP port 9555 could not be verified/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
  assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/i);
  assert.doesNotMatch(res.actionRequired, /recover/i);
});

test('an unreadable holder command line falls back to the plain close-and-retry guidance', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    deps: depsReturning(unverifiedAttach('unreadable-command-line')),
  });

  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /command line could not be read/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
});

test('a throwing diagnosis falls back to the generic close-and-retry message', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    deps: {
      resolveCdpAttachTarget: async () => {
        throw new Error('diagnosis exploded');
      },
    },
  });

  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
  assert.match(res.error, /already in use/i);
});

test('a hanging diagnosis is bounded and falls back before it can stall the command', async () => {
  const started = Date.now();
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    pid: PID,
    timeoutMs: 25,
    deps: {
      resolveCdpAttachTarget: () => new Promise(() => {}),
    },
  });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `expected a bounded diagnosis, took ${elapsed}ms`);
  assert.match(res.actionRequired, /in use by PID 4242/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
});

test('an unknown holder PID is resolved through isProfileInUse before diagnosing', async () => {
  const calls = [];
  let inUseCalls = 0;
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    deps: {
      isProfileInUse: async (profileDir) => {
        inUseCalls += 1;
        assert.equal(profileDir, PROFILE_DIR);
        return { inUse: true, pid: 5151 };
      },
      resolveCdpAttachTarget: async (profileDir, opts) => {
        calls.push({ profileDir, opts });
        return verifiedAttach(9444, 5151);
      },
    },
  });

  assert.equal(inUseCalls, 1);
  assert.equal(calls[0].opts.ownerPid, 5151);
  assert.match(res.actionRequired, /PID 5151/);
  assert.match(res.actionRequired, /CDP port 9444/);
  assert.match(res.actionRequired, /GEMINI_CHROME_CDP_PORT=9444/);
  assert.match(res.actionRequired, /same account's Chrome/);
});

test('a profile that is no longer held falls back without inventing a PID', async () => {
  let resolveCalls = 0;
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    deps: {
      isProfileInUse: async () => ({ inUse: false, pid: null }),
      resolveCdpAttachTarget: async () => {
        resolveCalls += 1;
        return verifiedAttach();
      },
    },
  });

  assert.equal(resolveCalls, 0);
  assert.match(res.actionRequired, /in use by another instance/);
  assert.match(res.actionRequired, /no live holder PID could be determined/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
  assert.match(res.error, /already in use/i);
});

test('a failing isProfileInUse still returns the generic message instead of throwing', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'generate',
    deps: {
      isProfileInUse: async () => {
        throw new Error('lock unreadable');
      },
    },
  });

  assert.match(res.actionRequired, /in use by another instance/);
  assert.match(res.actionRequired, /Close that Chrome window and retry generate/);
  assert.match(res.error, /already in use/i);
});

test('auth login and auth status point at the open window and never suggest recover', async () => {
  const login = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'auth login',
    pid: PID,
    account: 'personal',
    deps: depsReturning(verifiedAttach(9333)),
  });
  assert.match(login.actionRequired, /same account's Chrome/);
  assert.match(login.actionRequired, /Sign in directly in that open Chrome window/);
  assert.match(login.actionRequired, /auth login --account personal/);
  assert.doesNotMatch(login.actionRequired, /recover/i);
  assert.doesNotMatch(login.actionRequired, /backend=chrome-mcp/i);

  const status = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'auth status',
    pid: PID,
    account: 'personal',
    deps: depsReturning(verifiedAttach(9333)),
  });
  assert.match(status.actionRequired, /same account's Chrome/);
  assert.match(status.actionRequired, /Check the sign-in directly in that open Chrome window/);
  assert.match(status.actionRequired, /auth status --account personal/);
  assert.doesNotMatch(status.actionRequired, /recover/i);
  assert.doesNotMatch(status.actionRequired, /backend=chrome-mcp/i);
});

test('auth login without a verified endpoint still asks to close the window and retry', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'auth login',
    pid: PID,
    account: 'personal',
    deps: depsReturning(unverifiedAttach('no-debugging-port')),
  });

  assert.match(res.actionRequired, /Close that Chrome window and retry `auth login --account personal`/);
  assert.doesNotMatch(res.actionRequired, /Sign in directly/i);
  assert.doesNotMatch(res.actionRequired, /recover/i);
});

test('recover with a verified holder suggests retrying recover against the attached Chrome', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'recover',
    pid: PID,
    account: 'personal',
    target: 'image',
    deps: depsReturning(verifiedAttach(9333)),
  });

  assert.match(res.actionRequired, /same account's Chrome/);
  assert.match(res.actionRequired, /CDP port 9333/);
  assert.match(res.actionRequired, /Retry recover/);
  assert.match(res.actionRequired, /attaches to that Chrome over CDP/);
  assert.doesNotMatch(res.actionRequired, /backend=chrome-mcp/i);
});

test('recover without a verified endpoint asks to close the window before retrying', async () => {
  const res = await diagnoseProfileInUse(PROFILE_DIR, {
    command: 'recover',
    pid: PID,
    deps: depsReturning(unverifiedAttach('verification-failed', { port: 9555 })),
  });

  assert.match(res.actionRequired, /Close that Chrome window and retry recover/);
  assert.doesNotMatch(res.actionRequired, /same account/i);
});
