/** Protocol v1 validator tests: every rejection is caller-correctable input. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION,
  permissionDecisionOf,
  parseCatalog,
  parseInitialize,
  parsePersistence,
  parseSessionConfigure,
  parseSessionContext,
  parseSessionList,
  parseSessionOpen,
  parseSessionPrompt,
  parseSessionResume,
} from '../src/protocol.ts';

test('initialize accepts version 1 and rejects a missing version', () => {
  assert.deepEqual(parseInitialize({ protocolVersion: PROTOCOL_VERSION }), { protocolVersion: 1 });
  assert.throws(() => parseInitialize({}), /protocolVersion must be an integer/);
});

test('catalog requires an absolute-path field to be present', () => {
  assert.deepEqual(parseCatalog({ cwd: '/tmp' }), { cwd: '/tmp' });
  assert.throws(() => parseCatalog({}), /cwd must be a non-empty string/);
});

test('session/open accepts the full per-session context', () => {
  const parsed = parseSessionOpen({
    sessionId: 's1',
    cwd: '/tmp',
    model: 'p/m',
    mode: 'workspace-write',
    thinkingOption: 'high',
    systemPrompt: 'be brief',
    persist: true,
    title: 't',
    mcpServers: { echo: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { A: 'b' } } },
    toolPolicy: { preapproved: [{ kind: 'mcp', server: 'echo', tool: 'echo' }] },
  });
  assert.equal(parsed.sessionId, 's1');
  assert.equal(parsed.persist, true);
  assert.equal(parsed.thinkingOption, 'high');
  assert.deepEqual(parsed.mcpServers['echo'], {
    type: 'stdio',
    command: 'node',
    args: ['server.mjs'],
    env: { A: 'b' },
  });
});

test('session/open defaults persist to true and rejects a non-boolean', () => {
  assert.equal(parseSessionOpen({ sessionId: 's', cwd: '/tmp' }).persist, true);
  assert.throws(() => parseSessionOpen({ sessionId: 's', cwd: '/tmp', persist: 'yes' }), /persist must be a boolean/);
});

test('session/resume accepts the same per-session context as session/open', () => {
  const parsed = parseSessionResume({
    sessionId: 's1',
    cwd: '/tmp',
    persistence: { version: 1, data: { sessionId: 's1' } },
    systemPrompt: 'be brief',
    title: 'reloaded',
    thinkingOption: 'low',
    mcpServers: { echo: { type: 'http', url: 'https://example.test/mcp', headers: { 'x-k': 'v' } } },
    toolPolicy: { preapproved: [{ kind: 'mcp', server: 'echo', tool: 'echo' }] },
  });
  assert.equal(parsed.systemPrompt, 'be brief');
  assert.equal(parsed.title, 'reloaded');
  assert.deepEqual(parsed.toolPolicy, { preapproved: [{ kind: 'mcp', server: 'echo', tool: 'echo' }] });
  assert.deepEqual(parsed.mcpServers['echo'], {
    type: 'http',
    url: 'https://example.test/mcp',
    headers: { 'x-k': 'v' },
  });
});

test('session/resume rejects a persistence token for another session', () => {
  assert.throws(
    () =>
      parseSessionResume({
        sessionId: 's1',
        cwd: '/tmp',
        persistence: { version: 1, data: { sessionId: 's2' } },
      }),
    /must match sessionId/,
  );
});

test('persistence tokens require version 1 and a session id', () => {
  assert.deepEqual(parsePersistence({ version: 1, data: { sessionId: 's' } }), { version: 1, data: { sessionId: 's' } });
  assert.throws(() => parsePersistence({ version: 2, data: { sessionId: 's' } }), /version must be 1/);
});

test('mcp declarations reject unsupported transports and malformed fields', () => {
  assert.throws(() => parseSessionContext({ mcpServers: { a: { type: 'sse', url: 'x' } } }), /must be "stdio" or "http"/);
  assert.throws(() => parseSessionContext({ mcpServers: { a: { type: 'stdio' } } }), /command must be a non-empty string/);
  assert.throws(() => parseSessionContext({ mcpServers: { a: { type: 'http' } } }), /url must be a non-empty string/);
});

test('toolPolicy entries are validated', () => {
  assert.throws(() => parseSessionContext({ toolPolicy: { preapproved: 'x' } }), /preapproved must be an array/);
  assert.throws(() => parseSessionContext({ toolPolicy: { preapproved: [{ kind: 'other' }] } }), /kind "mcp"/);
});

test('prompt input accepts message content and command input', () => {
  const message = parseSessionPrompt({
    sessionId: 's',
    prompt: {
      clientMessageId: 'c1',
      delivery: 'auto',
      input: {
        type: 'message',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
      },
    },
  });
  assert.equal(message.prompt.input.type, 'message');
  const command = parseSessionPrompt({
    sessionId: 's',
    prompt: { clientMessageId: 'c2', delivery: 'steer', input: { type: 'command', name: 'compact', arguments: '' } },
  });
  assert.deepEqual(command.prompt.input, { type: 'command', name: 'compact', arguments: '' });
  assert.equal(command.prompt.delivery, 'steer');
});

test('prompt input rejects an empty content array and unknown blocks', () => {
  assert.throws(
    () => parseSessionPrompt({ sessionId: 's', prompt: { clientMessageId: 'c', delivery: 'auto', input: { type: 'message', content: [] } } }),
    /non-empty array/,
  );
  assert.throws(
    () =>
      parseSessionPrompt({
        sessionId: 's',
        prompt: { clientMessageId: 'c', delivery: 'auto', input: { type: 'message', content: [{ type: 'audio' }] } },
      }),
    /must be "text" or "image"/,
  );
  assert.throws(
    () => parseSessionPrompt({ sessionId: 's', prompt: { clientMessageId: 'c', delivery: 'later', input: { type: 'message', content: [{ type: 'text', text: 'x' }] } } }),
    /delivery/,
  );
});

test('configure accepts null clearing and rejects unknown shapes', () => {
  const parsed = parseSessionConfigure({ sessionId: 's', changes: { model: null, thinkingOption: 'high' } });
  assert.equal(parsed.changes.model, null);
  assert.equal(parsed.changes.thinkingOption, 'high');
  assert.equal('mode' in parsed.changes, false);
  assert.throws(() => parseSessionConfigure({ sessionId: 's', changes: { model: '' } }), /string or null/);
  assert.throws(() => parseSessionConfigure({ sessionId: 's' }), /changes must be an object/);
});

test('list parameters validate the limit', () => {
  assert.deepEqual(parseSessionList({}), {});
  assert.deepEqual(parseSessionList({ limit: 5 }), { limit: 5 });
  assert.throws(() => parseSessionList({ limit: 0 }), /positive integer/);
});

test('permission responses accept a string or an action object', () => {
  assert.equal(permissionDecisionOf('allow'), 'allow');
  assert.equal(permissionDecisionOf({ action: 'reject' }), 'reject');
  assert.throws(() => permissionDecisionOf({ action: 'maybe' }), /permission response/);
});
