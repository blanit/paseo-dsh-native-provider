#!/usr/bin/env node
/**
 * Minimal MCP stdio server used by the bridge smoke test.
 *
 * It implements the handshake, tool discovery, and one `echo` tool so the smoke
 * test can prove that per-session MCP mounting really starts a server and
 * completes discovery. Setting `MCP_MARKER_FILE` writes proof of the handshake.
 */

import { appendFileSync } from 'node:fs';

const marker = process.env.MCP_MARKER_FILE;
let buffer = '';

/** Answer one JSON-RPC frame. */
function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

/** Answer one JSON-RPC failure. */
function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

/** Record one marker line, when the caller asked for a marker file. */
function mark(line) {
  if (marker === undefined) return;
  try {
    appendFileSync(marker, `${line}\n`);
  } catch {
    // A marker failure must not break the protocol.
  }
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the provided text back.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
];

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length > 0) handle(line);
    index = buffer.indexOf('\n');
  }
});

/** Dispatch one inbound MCP frame. */
function handle(line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = frame;
  if (method === undefined) return;
  if (id === undefined) {
    if (method === 'notifications/initialized') mark('initialized');
    return;
  }
  switch (method) {
    case 'initialize':
      mark(`initialize:${JSON.stringify(params?.clientInfo ?? {})}`);
      reply(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'paseo-bridge-smoke-mcp', version: '1.0.0' },
      });
      return;
    case 'tools/list':
      mark('tools/list');
      reply(id, { tools: TOOLS });
      return;
    case 'tools/call': {
      const name = params?.name;
      mark(`tools/call:${String(name)}`);
      if (name !== 'echo') {
        fail(id, -32602, `unknown tool: ${String(name)}`);
        return;
      }
      const text = params?.arguments?.text ?? '';
      reply(id, { content: [{ type: 'text', text: `echo: ${String(text)}` }] });
      return;
    }
    case 'ping':
      reply(id, {});
      return;
    case 'resources/list':
      reply(id, { resources: [] });
      return;
    case 'prompts/list':
      reply(id, { prompts: [] });
      return;
    default:
      fail(id, -32601, `method not found: ${method}`);
  }
}
