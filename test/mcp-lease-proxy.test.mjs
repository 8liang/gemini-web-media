import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createDriverLease } from '../scripts/lib/driver-lease.mjs';
import { createLeaseProxy } from '../scripts/lib/mcp-lease-proxy.mjs';

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => {};
  return child;
}

function collect(stream) {
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  return {
    chunks,
    bytes() {
      return Buffer.concat(chunks);
    },
    lines() {
      const text = Buffer.concat(chunks).toString('utf8');
      return text.split('\n').filter((line) => line.length > 0);
    },
    length() {
      return chunks.reduce((total, chunk) => total + chunk.length, 0);
    },
  };
}

function makeLeaseStub(overrides = {}) {
  const state = {
    held: false,
    refreshCount: 0,
    acquireCount: 0,
    releaseCount: 0,
  };
  const lease = {
    idleMs: 60000,
    leasePath: '/tmp/gwm-test.lease',
    acquire: async () => {
      state.acquireCount += 1;
      state.held = true;
      return { acquired: true };
    },
    refresh: async () => {
      state.refreshCount += 1;
      return { refreshed: state.held };
    },
    release: async () => {
      state.releaseCount += 1;
      const wasHeld = state.held;
      state.held = false;
      return { released: wasHeld };
    },
    ...overrides,
  };
  lease.state = state;
  return lease;
}

function createHarness(lease, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const child = options.child ?? makeFakeChild();
  const proxy = createLeaseProxy({
    input,
    output,
    spawnChild: () => child,
    lease,
    account: 'personal',
    logger: () => {},
    ...options.proxyOptions,
  });
  return {
    input,
    output,
    child,
    proxy,
    childInput: collect(child.stdin),
    outputData: collect(output),
  };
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

function request(id, method, params) {
  const message = { jsonrpc: '2.0', id, method };
  if (params !== undefined) {
    message.params = params;
  }
  return message;
}

function lineOf(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

test('mcp-lease-proxy: relays bytes exactly across split UTF-8, huge lines, and unparseable input', async () => {
  const lease = makeLeaseStub();
  const harness = createHarness(lease);

  const utf8Message = Buffer.from(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { text: '你好，世界 — café 🚀' },
    })}\r\n`,
    'utf8',
  );
  const splitAt = utf8Message.findIndex((byte) => byte >= 0x80) + 1;
  const hugeLine = Buffer.from(
    `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { blob: 'a'.repeat(1200 * 1024) },
    })}\n`,
    'utf8',
  );
  const garbage = Buffer.from('this is definitely not json\n', 'utf8');
  const expected = Buffer.concat([utf8Message, hugeLine, garbage]);

  harness.input.write(utf8Message.subarray(0, splitAt));
  await delay(20);
  harness.input.write(utf8Message.subarray(splitAt));
  harness.input.write(hugeLine);
  harness.input.write(garbage);

  await waitFor(() => harness.childInput.length() === expected.length);
  assert.deepEqual(harness.childInput.bytes(), expected);
  assert.equal(lease.state.acquireCount + lease.state.refreshCount, 0);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: initialize, ping, tools/list, notifications, resources, and prompts pass without a lease', async () => {
  const lease = makeLeaseStub();
  const harness = createHarness(lease);
  const messages = [
    request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } }),
    request(2, 'ping'),
    request(3, 'tools/list'),
    request(4, 'resources/list'),
    request(5, 'prompts/list'),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
  ];
  for (const message of messages) {
    harness.input.write(lineOf(message));
  }

  const expected = Buffer.concat(messages.map((message) => lineOf(message)));
  await waitFor(() => harness.childInput.length() === expected.length);
  assert.deepEqual(harness.childInput.bytes(), expected);
  assert.equal(lease.state.acquireCount, 0);
  assert.equal(lease.state.refreshCount, 0);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: refuses tools/call with an isError result naming the holder', async () => {
  const holder = {
    account: 'personal',
    pid: 4242,
    cwd: '/work/other-session',
    secondsSinceActivity: 12,
    secondsUntilExpiry: 45,
    idleMs: 180000,
  };
  const lease = makeLeaseStub({
    acquire: async () => ({ acquired: false, holder }),
  });
  const harness = createHarness(lease);

  harness.input.write(lineOf(request(7, 'tools/call', { name: 'browser_navigate', arguments: { url: 'x' } })));

  const line = await waitFor(() => harness.outputData.lines()[0]);
  const response = JSON.parse(line);
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 7);
  assert.equal(response.result.isError, true);
  assert.equal(response.result.content.length, 1);
  assert.equal(response.result.content[0].type, 'text');
  const text = response.result.content[0].text;
  assert.match(text, /"personal"/);
  assert.match(text, /PID 4242/);
  assert.match(text, /\/work\/other-session/);
  assert.match(text, /12s ago/);
  assert.match(text, /45s/);
  assert.match(text, /no browser action/i);
  assert.match(text, /Wait .*retry/i);
  assert.match(text, /node scripts\/gemini-web-media\.mjs recover --chat-url <url> --target <image\|video\|music>/);

  assert.equal(harness.childInput.length(), 0);
  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: a held lease is refreshed and the call is forwarded', async () => {
  const lease = makeLeaseStub({ idleMs: 60000 });
  lease.state.held = true;
  const harness = createHarness(lease);
  const message = request(8, 'tools/call', { name: 'browser_snapshot' });
  harness.input.write(lineOf(message));

  await waitFor(() => harness.childInput.length() > 0);
  assert.deepEqual(harness.childInput.bytes(), lineOf(message));
  assert.equal(lease.state.refreshCount, 1);
  assert.equal(lease.state.acquireCount, 0);
  assert.equal(harness.proxy.getInFlightCount(), 1);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: acquiring is serialized so message order is preserved', async () => {
  let releaseAcquire;
  const acquired = new Promise((resolve) => {
    releaseAcquire = resolve;
  });
  const lease = makeLeaseStub({
    acquire: async () => {
      await acquired;
      return { acquired: true };
    },
  });
  const harness = createHarness(lease);
  const call = request(1, 'tools/call', { name: 'browser_click' });
  const ping = request(2, 'ping');
  harness.input.write(lineOf(call));
  harness.input.write(lineOf(ping));

  await delay(50);
  assert.equal(harness.childInput.length(), 0, 'nothing may overtake the pending acquisition');
  releaseAcquire();
  await waitFor(() => harness.childInput.lines().length === 2);
  assert.deepEqual(harness.childInput.bytes(), Buffer.concat([lineOf(call), lineOf(ping)]));

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: a batch answers refused tools/call entries and forwards the rest in order', async () => {
  const holder = {
    account: 'personal',
    pid: 4242,
    cwd: '/work/other',
    secondsSinceActivity: 1,
    secondsUntilExpiry: 30,
  };
  const lease = makeLeaseStub({
    acquire: async () => ({ acquired: false, holder }),
  });
  const harness = createHarness(lease);
  const batch = [
    request(1, 'tools/call', { name: 'browser_navigate' }),
    request(2, 'ping'),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ];
  harness.input.write(lineOf(batch));

  const refusal = JSON.parse(await waitFor(() => harness.outputData.lines()[0]));
  assert.equal(refusal.id, 1);
  assert.equal(refusal.result.isError, true);

  const forwarded = await waitFor(() => harness.childInput.lines()[0]);
  assert.deepEqual(JSON.parse(forwarded), [batch[1], batch[2]]);
  assert.equal(harness.outputData.lines().length, 1);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: a batch with a valid lease is forwarded byte-exactly', async () => {
  const lease = makeLeaseStub();
  lease.state.held = true;
  const harness = createHarness(lease);
  const batch = [
    request(1, 'tools/call', { name: 'browser_navigate' }),
    request(2, 'ping'),
  ];
  harness.input.write(lineOf(batch));

  await waitFor(() => harness.childInput.length() > 0);
  assert.deepEqual(harness.childInput.bytes(), lineOf(batch));
  assert.equal(harness.proxy.getInFlightCount(), 1);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: heartbeat keeps the lease alive while a tools/call is pending', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-proxy-heartbeat-'));
  try {
    const profileDir = path.join(home, 'profiles', 'personal');
    const lease = createDriverLease({
      stateHome: home,
      profileDir,
      account: 'personal',
      port: 9444,
      cwd: '/work/proxy',
      idleMs: 1000,
    });
    const competitor = createDriverLease({
      stateHome: home,
      profileDir,
      account: 'personal',
      port: 9444,
      cwd: '/work/competitor',
      idleMs: 1000,
    });
    const harness = createHarness(lease);
    harness.input.write(lineOf(request(1, 'tools/call', { name: 'browser_wait_for' })));
    await waitFor(() => lease.inspect().status === 'live');

    // Idle timeout is 1000ms; the in-flight call spans several of them.
    await delay(2200);
    const whileInFlight = await competitor.acquire();
    assert.equal(whileInFlight.acquired, false, 'heartbeat must keep the lease live');
    assert.ok(lease.inspect().secondsSinceActivity <= 1);

    harness.child.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } })}\n`,
    );
    await waitFor(() => harness.proxy.getInFlightCount() === 0);

    // Without in-flight calls the lease goes idle and another session may drive.
    await delay(1500);
    const afterIdle = await competitor.acquire();
    assert.equal(afterIdle.acquired, true);

    await competitor.release();
    harness.input.end();
    await harness.proxy.flush();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('mcp-lease-proxy: numeric and string ids are distinct and notifications/cancelled ends an id', async () => {
  const lease = makeLeaseStub({ idleMs: 300 });
  lease.state.held = true;
  const harness = createHarness(lease);
  harness.input.write(lineOf(request(1, 'tools/call', { name: 'browser_navigate' })));
  harness.input.write(lineOf(request('1', 'tools/call', { name: 'browser_navigate' })));
  await waitFor(() => harness.proxy.getInFlightCount() === 2);
  assert.deepEqual(harness.proxy.getInFlightKeys().sort(), ['n:1', 's:1']);

  await delay(400);
  assert.ok(lease.state.refreshCount >= 1, 'heartbeat should run for in-flight calls');

  harness.input.write(
    lineOf({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
  );
  await waitFor(() => harness.proxy.getInFlightCount() === 1);
  assert.deepEqual(harness.proxy.getInFlightKeys(), ['s:1']);

  harness.input.write(
    lineOf({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } }),
  );
  await waitFor(() => harness.proxy.getInFlightCount() === 0);

  await delay(100);
  const refreshAfterCancel = lease.state.refreshCount;
  await delay(600);
  assert.equal(lease.state.refreshCount, refreshAfterCancel, 'heartbeat must stop when nothing is in flight');

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: a completed browser_close releases the lease and the next call re-acquires', async () => {
  const lease = makeLeaseStub();
  const harness = createHarness(lease);
  harness.input.write(lineOf(request(5, 'tools/call', { name: 'browser_close' })));
  await waitFor(() => harness.childInput.lines().length === 1);
  assert.equal(lease.state.acquireCount, 1);
  assert.equal(lease.state.held, true);

  harness.child.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'closed' }] } })}\n`,
  );
  await waitFor(() => lease.state.releaseCount === 1);
  assert.equal(lease.state.held, false);

  harness.input.write(lineOf(request(6, 'tools/call', { name: 'browser_navigate' })));
  await waitFor(() => harness.childInput.lines().length === 2);
  assert.equal(lease.state.acquireCount, 2);
  assert.equal(lease.state.held, true);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: closing client stdin releases the lease and ends the child stdin', async () => {
  const lease = makeLeaseStub();
  const harness = createHarness(lease);
  harness.input.write(lineOf(request(1, 'tools/call', { name: 'browser_snapshot' })));
  await waitFor(() => harness.childInput.lines().length === 1);
  assert.equal(lease.state.held, true);

  harness.input.end();
  await waitFor(() => harness.child.stdin.writableEnded);
  await waitFor(() => lease.state.releaseCount >= 1);
  assert.equal(lease.state.held, false);
  await harness.proxy.flush();
});

test('mcp-lease-proxy: lease storage failures fail closed with an isError result', async () => {
  const lease = makeLeaseStub({
    refresh: async () => ({ refreshed: false }),
    acquire: async () => {
      throw new Error('EACCES: lease directory is not writable');
    },
  });
  const harness = createHarness(lease);
  harness.input.write(lineOf(request(9, 'tools/call', { name: 'browser_navigate' })));

  const response = JSON.parse(await waitFor(() => harness.outputData.lines()[0]));
  assert.equal(response.id, 9);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /lease/);
  assert.match(response.result.content[0].text, /EACCES/);
  assert.equal(harness.childInput.length(), 0);

  harness.input.end();
  await harness.proxy.flush();
});

test('mcp-lease-proxy: EPIPE on either side and destroyed streams do not throw', async () => {
  const holder = {
    account: 'personal',
    pid: 4242,
    cwd: '/work/other',
    secondsSinceActivity: 0,
    secondsUntilExpiry: 10,
  };
  const lease = makeLeaseStub({ acquire: async () => ({ acquired: false, holder }) });
  const harness = createHarness(lease);

  harness.input.write(lineOf(request(1, 'tools/call', { name: 'browser_navigate' })));
  await waitFor(() => harness.outputData.lines().length === 1);

  harness.output.destroy();
  harness.input.write(lineOf(request(2, 'tools/call', { name: 'browser_navigate' })));
  harness.input.write(lineOf(request(3, 'ping')));
  await harness.proxy.flush();

  harness.child.stdin.destroy();
  harness.input.write(lineOf(request(4, 'ping')));
  await delay(50);
  await harness.proxy.flush();
  harness.input.end();
});

test('mcp-lease-proxy: a single message above the backpressure limit does not deadlock either direction', async () => {
  const harness = createHarness(makeLeaseStub());
  const big = 'a'.repeat(10 * 1024 * 1024);
  const fromClient = lineOf({ jsonrpc: '2.0', method: 'notifications/progress', params: { big } });
  const fromServer = lineOf({ jsonrpc: '2.0', id: 1, result: { big } });
  const send = async (stream, buffer) => {
    for (let at = 0; at < buffer.length; at += 64 * 1024) {
      stream.write(buffer.subarray(at, at + 64 * 1024));
      await delay(0);
    }
  };
  await Promise.all([send(harness.input, fromClient), send(harness.child.stdout, fromServer)]);

  await waitFor(() => harness.childInput.length() === fromClient.length);
  await waitFor(() => harness.outputData.length() === fromServer.length);
});

test('mcp-lease-proxy: flush settles when the child dies while its stdin is backpressured', async () => {
  const child = makeFakeChild();
  child.stdin = new PassThrough({ highWaterMark: 16 });
  const input = new PassThrough();
  const proxy = createLeaseProxy({
    input,
    output: new PassThrough(),
    spawnChild: () => child,
    lease: makeLeaseStub(),
    logger: () => {},
  });
  input.write(lineOf(request(1, 'ping', { pad: 'x'.repeat(1024) })));
  await waitFor(() => child.stdin.writableNeedDrain);
  child.stdin.destroy();

  const outcome = await Promise.race([
    proxy.flush().then(() => 'flushed'),
    delay(1000, 'hung'),
  ]);
  assert.equal(outcome, 'flushed');
});

test('mcp-lease-proxy: a refused tools/call without an id is dropped without a response', async () => {
  const lease = makeLeaseStub({
    refresh: async () => ({ refreshed: false }),
    acquire: async () => ({ acquired: false, holder: { pid: 1 } }),
  });
  const harness = createHarness(lease);
  harness.input.write(lineOf({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'x' } }));
  harness.input.write(lineOf(request(2, 'ping')));
  await waitFor(() => harness.childInput.lines().length === 1);
  await harness.proxy.flush();
  assert.equal(harness.outputData.lines().length, 0);
});
