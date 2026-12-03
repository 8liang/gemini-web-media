import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDriverLease } from '../scripts/lib/driver-lease.mjs';
import { createLeaseProxy } from '../scripts/lib/mcp-lease-proxy.mjs';

const STUB_PATH = fileURLToPath(new URL('./fixtures/stub-mcp-server.mjs', import.meta.url));

function createClient(input, output) {
  const pending = new Map();
  let buffer = '';
  let nextId = 1;

  output.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.trim()) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      for (const entry of Array.isArray(message) ? message : [message]) {
        if (entry && Object.hasOwn(entry, 'id') && pending.has(String(entry.id))) {
          const resolve = pending.get(String(entry.id));
          pending.delete(String(entry.id));
          resolve(entry);
        }
      }
    }
  });

  return {
    call(method, params) {
      const id = nextId;
      nextId += 1;
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`timed out waiting for ${method}`));
        }, 8000);
        pending.set(String(id), (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
      const request = { jsonrpc: '2.0', id, method };
      if (params !== undefined) {
        request.params = params;
      }
      input.write(`${JSON.stringify(request)}\n`);
      return response;
    },
    notify(method, params) {
      const notification = { jsonrpc: '2.0', method };
      if (params !== undefined) {
        notification.params = params;
      }
      input.write(`${JSON.stringify(notification)}\n`);
    },
  };
}

function startWrapper({ home, profileDir, cwd, logPath }) {
  const lease = createDriverLease({
    stateHome: home,
    profileDir,
    account: 'personal',
    port: 9444,
    cwd,
    idleMs: 60000,
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const child = spawn(process.execPath, [STUB_PATH], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, STUB_MCP_LOG: logPath },
  });
  const proxy = createLeaseProxy({
    input,
    output,
    spawnChild: () => child,
    lease,
    account: 'personal',
    logger: () => {},
  });
  return { lease, input, output, child, proxy, client: createClient(input, output) };
}

async function stopWrapper(wrapper) {
  wrapper.input.end();
  if (wrapper.child.exitCode === null && !wrapper.child.killed) {
    await Promise.race([
      once(wrapper.child, 'exit'),
      (async () => {
        const startedAt = Date.now();
        while (wrapper.child.exitCode === null && Date.now() - startedAt < 3000) {
          await delay(20);
        }
      })(),
    ]);
  }
  await wrapper.proxy.flush();
}

async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const startedAt = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) {
      return value;
    }
    if (Date.now() - startedAt > timeout) {
      throw new Error('waitFor timed out');
    }
    await delay(interval);
  }
}

function readStubLog(logPath) {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

test('lease e2e: two wrappers share one Chrome state home; only one drives at a time', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-lease-e2e-'));
  const profileDir = path.join(home, 'profiles', 'personal');
  const logPath = path.join(home, 'stub.log');
  const first = startWrapper({ home, profileDir, cwd: '/work/primary', logPath });
  const second = startWrapper({ home, profileDir, cwd: '/work/secondary', logPath });

  try {
    // 1. The first session initializes and drives.
    const initialized = await first.client.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'first', version: '1.0.0' },
    });
    assert.equal(initialized.result.serverInfo.name, 'stub-mcp');

    const driven = await first.client.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://gemini.google.com/app' },
    });
    assert.equal(driven.result.isError, undefined);
    assert.equal(driven.result.content[0].text, 'stub:browser_navigate');
    assert.equal(first.lease.inspect().status, 'live');

    // 2. The second session still mounts: initialize, ping, and tools/list work without the lease.
    const secondInit = await second.client.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'second', version: '1.0.0' },
    });
    assert.equal(secondInit.result.serverInfo.name, 'stub-mcp');
    const listed = await second.client.call('tools/list');
    assert.ok(listed.result.tools.some((tool) => tool.name === 'browser_navigate'));
    assert.equal(second.lease.inspect().heldByUs, false);

    // 3. Its tools/call is refused locally; the stub never sees a second browser call.
    const refused = await second.client.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://gemini.google.com/app' },
    });
    assert.equal(refused.result.isError, true);
    const refusalText = refused.result.content[0].text;
    assert.match(refusalText, /"personal"/);
    assert.match(refusalText, new RegExp(`PID ${process.pid}`));
    assert.match(refusalText, /\/work\/primary/);
    assert.match(refusalText, /recover --chat-url <url> --target <image\|video\|music>/);
    assert.match(refusalText, /no browser action/i);

    const callsWhileFirstAlive = readStubLog(logPath).filter((entry) => entry.method === 'tools/call');
    assert.equal(callsWhileFirstAlive.length, 1);
    assert.equal(callsWhileFirstAlive[0].pid, first.child.pid);

    // 4. When the first session exits, its lease is released and the second can drive.
    await stopWrapper(first);
    await waitFor(() => first.lease.inspect().status === 'missing');

    const secondDrive = await second.client.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://gemini.google.com/app' },
    });
    assert.equal(secondDrive.result.isError, undefined);
    assert.equal(secondDrive.result.content[0].text, 'stub:browser_navigate');
    assert.equal(second.lease.inspect().status, 'live');

    const allCalls = readStubLog(logPath).filter((entry) => entry.method === 'tools/call');
    assert.equal(allCalls.length, 2);
    assert.equal(allCalls[1].pid, second.child.pid);
    assert.notEqual(first.child.pid, second.child.pid);
  } finally {
    await stopWrapper(first);
    await stopWrapper(second);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
