#!/usr/bin/env node
import fs from 'node:fs';
import { createInterface } from 'node:readline';

// Minimal MCP server used by tests: answers initialize/tools/list/tools/call and
// exits when its stdin closes. Each request is appended to STUB_MCP_LOG when set,
// so a test can prove which wrapper actually reached the browser server.
const logPath = process.env.STUB_MCP_LOG || '';

function logRequest(message) {
  if (!logPath) {
    return;
  }
  try {
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        ts: Date.now(),
        pid: process.pid,
        method: message?.method ?? null,
        id: message?.id ?? null,
        name: message?.params?.name ?? null,
      })}\n`,
    );
  } catch {
    // Logging is best-effort only.
  }
}

function handleMessage(message) {
  if (!message || typeof message !== 'object') {
    return;
  }
  logRequest(message);
  if (typeof message.method !== 'string' || message.id === undefined) {
    return;
  }

  let result;
  if (message.method === 'initialize') {
    result = {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'stub-mcp', version: '1.0.0' },
    };
  } else if (message.method === 'tools/list') {
    result = {
      tools: [
        { name: 'browser_navigate', description: 'stub navigate', inputSchema: { type: 'object' } },
        { name: 'browser_close', description: 'stub close', inputSchema: { type: 'object' } },
      ],
    };
  } else if (message.method === 'tools/call') {
    result = {
      content: [{ type: 'text', text: `stub:${message.params?.name}` }],
    };
  } else {
    result = {};
  }

  const respond = () => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
  };
  if (message.method === 'tools/call' && message.params?.name === 'stub_slow') {
    setTimeout(respond, Number(message.params?.arguments?.ms) || 800);
  } else {
    respond();
  }
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (Array.isArray(message)) {
    for (const entry of message) {
      handleMessage(entry);
    }
  } else {
    handleMessage(message);
  }
});
reader.on('close', () => {
  process.exit(0);
});
