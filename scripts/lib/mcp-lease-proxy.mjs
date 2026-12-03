import { Buffer } from 'node:buffer';
import { DEFAULT_DRIVER_LEASE_IDLE_MS, formatDriverLeaseRefusal } from './driver-lease.mjs';

const NEWLINE_BYTE = 0x0a;
const NEWLINE_BUFFER = Buffer.from([NEWLINE_BYTE]);
const HIGH_WATER_BYTES = 8 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;

/**
 * Split a byte stream on the newline BYTE. Lines are Buffer slices of the original
 * chunks, so multi-byte UTF-8 characters or huge base64 screenshots that arrive in
 * arbitrary chunks are reassembled without decoding.
 */
function createLineSplitter(onLine) {
  let pending = [];
  let pendingLength = 0;

  function emit(chunk, start, end) {
    if (pendingLength === 0) {
      onLine(chunk.subarray(start, end));
      return;
    }
    pending.push(chunk.subarray(start, end));
    const line = Buffer.concat(pending, pendingLength + (end - start));
    pending = [];
    pendingLength = 0;
    onLine(line);
  }

  return {
    push(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      for (let index = 0; index < buffer.length; index += 1) {
        if (buffer[index] === NEWLINE_BYTE) {
          emit(buffer, start, index);
          start = index + 1;
        }
      }
      if (start < buffer.length) {
        const rest = buffer.subarray(start);
        pending.push(rest);
        pendingLength += rest.length;
      }
    },
    flush() {
      if (pendingLength === 0) {
        return null;
      }
      const rest = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLength);
      pending = [];
      pendingLength = 0;
      return rest;
    },
  };
}

function parseLine(line) {
  try {
    return { ok: true, value: JSON.parse(line.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

function idKey(id) {
  if (typeof id === 'number') {
    return `n:${id}`;
  }
  if (typeof id === 'string') {
    return `s:${id}`;
  }
  try {
    return `j:${JSON.stringify(id)}`;
  } catch {
    return 'j:unknown';
  }
}

function classifyClientMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { kind: 'pass' };
  }
  if (typeof message.method !== 'string') {
    return { kind: 'pass' };
  }
  if (message.method === 'tools/call') {
    return {
      kind: 'tools-call',
      toolName: typeof message.params?.name === 'string' ? message.params.name : null,
    };
  }
  if (message.method === 'notifications/cancelled') {
    return { kind: 'cancel', requestId: message.params?.requestId };
  }
  return { kind: 'pass' };
}

function isResponseMessage(message) {
  return (
    Boolean(message) &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    typeof message.method !== 'string' &&
    Object.hasOwn(message, 'id') &&
    (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))
  );
}

function withNewline(line) {
  return Buffer.concat([line, NEWLINE_BUFFER]);
}

/**
 * Write a buffer and wait for `drain` when the stream applies backpressure.
 * EPIPE / destroyed streams resolve `false` instead of throwing.
 */
function writeBuffer(stream, buffer, state) {
  if (!stream || state.broken || stream.destroyed || stream.writableEnded) {
    return Promise.resolve(false);
  }
  let ok;
  try {
    ok = stream.write(buffer);
  } catch {
    state.broken = true;
    return Promise.resolve(false);
  }
  if (ok !== false) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onError);
      resolve(value);
    };
    const onDrain = () => finish(true);
    const onError = () => {
      state.broken = true;
      finish(false);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    // A dying peer may close without ever emitting drain or error.
    stream.once('close', onError);
    if (stream.destroyed) {
      finish(false);
    }
  });
}

function refusalResponse(id, text) {
  const response = {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      isError: true,
    },
  };
  return Buffer.from(`${JSON.stringify(response)}\n`, 'utf8');
}

/**
 * Transparent stdio JSON-RPC proxy in front of the Playwright MCP child.
 *
 * Every byte is relayed unchanged; messages are parsed only to inspect `tools/call`
 * for the lazy driver lease, to track in-flight request ids for heartbeats, and to
 * notice a completed `browser_close`. Protocol methods (initialize, ping, tools/list,
 * notifications, resources, prompts) always pass through without a lease.
 *
 * @param {object} options
 * @param {import('node:stream').Readable} [options.input]  client -> wrapper stdin
 * @param {import('node:stream').Writable} [options.output] wrapper -> client stdout
 * @param {() => import('node:child_process').ChildProcess} options.spawnChild
 * @param {object|null} [options.lease] driver lease from createDriverLease
 */
export function createLeaseProxy(options = {}) {
  const {
    input = process.stdin,
    output = process.stdout,
    spawnChild,
    lease = null,
    account = null,
    logger = (message) => {
      try {
        process.stderr.write(`${message}\n`);
      } catch {
        // stderr may already be closed.
      }
    },
    heartbeatIntervalMs = null,
  } = options;

  if (typeof spawnChild !== 'function') {
    throw new TypeError('createLeaseProxy requires a spawnChild function');
  }
  if (!input || !output) {
    throw new TypeError('createLeaseProxy requires input and output streams');
  }

  const child = spawnChild();
  if (!child || !child.stdin || !child.stdout) {
    throw new TypeError(
      'spawnChild must return a child process spawned with piped stdin and stdout',
    );
  }

  const leaseIdleMs =
    Number.isFinite(lease?.idleMs) && lease.idleMs > 0
      ? lease.idleMs
      : DEFAULT_DRIVER_LEASE_IDLE_MS;
  const heartbeatEveryMs =
    Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
      ? Math.floor(heartbeatIntervalMs)
      : Math.max(250, Math.floor(leaseIdleMs / 3));

  const inFlight = new Map();
  const outputState = { broken: false };
  const childStdinState = { broken: false };
  let outputChain = Promise.resolve();
  let childChain = Promise.resolve();
  let clientChain = Promise.resolve();
  let serverChain = Promise.resolve();
  let clientPendingBytes = 0;
  let serverPendingBytes = 0;
  let inputClosed = false;
  let heartbeatTimer = null;
  let heartbeatBusy = false;
  let inputPaused = false;
  let childStdoutPaused = false;

  output.on('error', () => {
    outputState.broken = true;
  });
  child.stdin.on('error', () => {
    childStdinState.broken = true;
  });
  input.on('error', () => {});
  child.stdout.on('error', () => {});
  // Wiring reports spawn errors; this listener only keeps them from becoming uncaught.
  child.on('error', () => {});

  function enqueueOutput(buffer) {
    if (outputState.broken) {
      return outputChain;
    }
    outputChain = outputChain
      .then(() => writeBuffer(output, buffer, outputState))
      .catch(() => false)
      .then(() => undefined);
    return outputChain;
  }

  function enqueueChildWrite(buffer) {
    if (childStdinState.broken) {
      return childChain;
    }
    childChain = childChain
      .then(() => writeBuffer(child.stdin, buffer, childStdinState))
      .catch(() => false)
      .then(() => undefined);
    return childChain;
  }

  function enqueueClientWrite(buffer) {
    return enqueueChildWrite(buffer);
  }

  function storageFailureText(err) {
    const leasePath = lease?.leasePath ? ` "${lease.leasePath}"` : '';
    return (
      `The Chrome driver lease${leasePath} could not be read or written ` +
      `(${err?.message || err}). Refusing this browser action so two sessions cannot drive ` +
      'the same Chrome. Check that the state directory under GEMINI_WEB_MEDIA_HOME is ' +
      'writable, then retry.'
    );
  }

  async function ensureLease() {
    if (!lease) {
      return { ok: true };
    }
    try {
      const refreshed = await lease.refresh();
      if (refreshed?.refreshed) {
        return { ok: true };
      }
      const acquired = await lease.acquire();
      if (acquired?.acquired) {
        return { ok: true };
      }
      return { ok: false, text: formatDriverLeaseRefusal(acquired?.holder) };
    } catch (err) {
      return { ok: false, text: storageFailureText(err) };
    }
  }

  function trackInFlight(message) {
    if (message.id === undefined || message.id === null) {
      return;
    }
    inFlight.set(idKey(message.id), {
      id: message.id,
      tool: classifyClientMessage(message).toolName,
      browserClose: message.params?.name === 'browser_close',
    });
  }

  function untrackId(id) {
    const removed = inFlight.delete(idKey(id));
    if (removed) {
      updateHeartbeat();
    }
    return removed;
  }

  function updateHeartbeat() {
    if (!lease) {
      return;
    }
    if (inFlight.size > 0 && !heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        void heartbeatTick();
      }, heartbeatEveryMs);
      heartbeatTimer.unref?.();
    } else if (inFlight.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  async function heartbeatTick() {
    if (heartbeatBusy || inFlight.size === 0 || !lease) {
      return;
    }
    heartbeatBusy = true;
    try {
      const refreshed = await lease.refresh();
      if (!refreshed?.refreshed) {
        logger(
          'chrome-mcp-server: driver lease was lost while a tool call was in flight; ' +
            'another session may now drive the browser.',
        );
        stopHeartbeat();
      }
    } catch (err) {
      logger(
        `chrome-mcp-server: could not heartbeat the driver lease: ${err?.message || err}`,
      );
    } finally {
      heartbeatBusy = false;
    }
  }

  async function releaseLease() {
    if (!lease) {
      return;
    }
    try {
      await lease.release();
    } catch (err) {
      logger(`chrome-mcp-server: driver lease release failed: ${err?.message || err}`);
    }
  }

  function resumeInputIfDrained() {
    if (inputPaused && clientPendingBytes <= LOW_WATER_BYTES) {
      inputPaused = false;
      input.resume();
    }
  }

  function resumeChildIfDrained() {
    if (childStdoutPaused && serverPendingBytes <= LOW_WATER_BYTES) {
      childStdoutPaused = false;
      child.stdout.resume();
    }
  }

  function acceptClientBytes(length) {
    clientPendingBytes += length;
    if (!inputPaused && clientPendingBytes > HIGH_WATER_BYTES) {
      inputPaused = true;
      input.pause();
    }
  }

  function acceptServerBytes(length) {
    serverPendingBytes += length;
    if (!childStdoutPaused && serverPendingBytes > HIGH_WATER_BYTES) {
      childStdoutPaused = true;
      child.stdout.pause();
    }
  }

  async function handleClientLine(line) {
    const parsed = parseLine(line);
    if (!parsed.ok) {
      // Unparseable lines are forwarded untouched; the server decides what to do.
      await enqueueClientWrite(withNewline(line));
      return;
    }

    const message = parsed.value;
    if (Array.isArray(message)) {
      await handleBatch(line, message);
      return;
    }

    const kind = classifyClientMessage(message);
    if (kind.kind === 'tools-call') {
      const decision = await ensureLease();
      if (!decision.ok) {
        // A message without an id is a notification; JSON-RPC forbids answering it.
        if (message.id !== undefined) {
          await enqueueOutput(refusalResponse(message.id, decision.text));
        }
        return;
      }
      trackInFlight(message);
      await enqueueClientWrite(withNewline(line));
      updateHeartbeat();
      return;
    }

    if (kind.kind === 'cancel' && kind.requestId !== undefined && kind.requestId !== null) {
      untrackId(kind.requestId);
    }
    await enqueueClientWrite(withNewline(line));
  }

  async function handleBatch(line, entries) {
    let hasToolsCall = false;
    for (const entry of entries) {
      const kind = classifyClientMessage(entry);
      if (kind.kind === 'cancel' && kind.requestId !== undefined && kind.requestId !== null) {
        untrackId(kind.requestId);
      }
      if (kind.kind === 'tools-call') {
        hasToolsCall = true;
      }
    }

    if (!hasToolsCall) {
      await enqueueClientWrite(withNewline(line));
      return;
    }

    const decision = await ensureLease();
    if (!decision.ok) {
      const survivors = [];
      const refused = [];
      for (const entry of entries) {
        if (classifyClientMessage(entry).kind === 'tools-call') {
          if (entry.id !== undefined) {
            refused.push(entry);
          }
        } else {
          survivors.push(entry);
        }
      }
      if (survivors.length > 0) {
        await enqueueClientWrite(Buffer.from(`${JSON.stringify(survivors)}\n`, 'utf8'));
      }
      for (const entry of refused) {
        await enqueueOutput(refusalResponse(entry.id, decision.text));
      }
      return;
    }

    for (const entry of entries) {
      if (classifyClientMessage(entry).kind === 'tools-call') {
        trackInFlight(entry);
      }
    }
    await enqueueClientWrite(withNewline(line));
    updateHeartbeat();
  }

  async function handleServerLine(line) {
    const parsed = parseLine(line);
    let releaseAfterForwarding = false;

    if (parsed.ok) {
      const messages = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      let changed = false;
      for (const message of messages) {
        if (!isResponseMessage(message)) {
          continue;
        }
        const record = inFlight.get(idKey(message.id));
        if (!record) {
          continue;
        }
        inFlight.delete(idKey(message.id));
        changed = true;
        if (record.browserClose) {
          releaseAfterForwarding = true;
        }
      }
      if (changed) {
        updateHeartbeat();
      }
    }

    await enqueueOutput(withNewline(line));
    if (releaseAfterForwarding) {
      await releaseLease();
    }
  }

  // Only complete, queued lines count toward backpressure. Counting a partial line would pause
  // the stream that still has to deliver its newline, deadlocking on one oversized message.
  const clientSplitter = createLineSplitter((line) => {
    acceptClientBytes(line.length + 1);
    clientChain = clientChain
      .then(() => handleClientLine(line))
      .catch((err) => {
        logger(`chrome-mcp-server: failed to handle a client message: ${err?.message || err}`);
      })
      .then(() => {
        clientPendingBytes = Math.max(0, clientPendingBytes - (line.length + 1));
        resumeInputIfDrained();
      });
  });

  const serverSplitter = createLineSplitter((line) => {
    acceptServerBytes(line.length + 1);
    serverChain = serverChain
      .then(() => handleServerLine(line))
      .catch((err) => {
        logger(`chrome-mcp-server: failed to handle a server message: ${err?.message || err}`);
      })
      .then(() => {
        serverPendingBytes = Math.max(0, serverPendingBytes - (line.length + 1));
        resumeChildIfDrained();
      });
  });

  input.on('data', (chunk) => {
    clientSplitter.push(chunk);
  });

  child.stdout.on('data', (chunk) => {
    serverSplitter.push(chunk);
  });

  function endChildStdin() {
    try {
      if (child.stdin && !child.stdin.writableEnded && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // The child may already have exited.
    }
  }

  function handleInputClosed() {
    if (inputClosed) {
      return;
    }
    inputClosed = true;
    const remainder = clientSplitter.flush();
    clientChain = clientChain
      .then(async () => {
        if (remainder && remainder.length > 0) {
          await enqueueClientWrite(remainder);
        }
        await releaseLease();
        // Let the MCP child observe EOF and exit on its own; the wiring propagates its code.
        endChildStdin();
      })
      .catch((err) => {
        logger(`chrome-mcp-server: failed while closing stdin: ${err?.message || err}`);
      });
  }

  input.on('end', handleInputClosed);
  input.on('close', handleInputClosed);
  if (input.readableEnded) {
    // The client may have closed its side before the wrapper finished starting.
    handleInputClosed();
  }

  child.stdout.on('end', () => {
    const remainder = serverSplitter.flush();
    if (remainder && remainder.length > 0) {
      serverChain = serverChain.then(() => enqueueOutput(remainder));
    }
  });

  child.on('exit', () => {
    stopHeartbeat();
    void releaseLease();
  });
  child.on('close', () => {
    stopHeartbeat();
    void releaseLease();
  });

  async function flush() {
    // A write that triggers another write may extend a chain; settling a few times
    // makes flush idempotent without waiting for streams that stay open forever.
    for (let pass = 0; pass < 3; pass += 1) {
      await Promise.allSettled([clientChain, serverChain, outputChain, childChain]);
    }
  }

  return {
    child,
    flush,
    releaseLease,
    getInFlightCount: () => inFlight.size,
    getInFlightKeys: () => [...inFlight.keys()],
    get inputClosed() {
      return inputClosed;
    },
    heartbeatIntervalMs: heartbeatEveryMs,
    account,
  };
}
