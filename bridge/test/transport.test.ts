/** NDJSON transport tests: framing, error codes, stdout purity, and EOF. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { NdjsonTransport, type RequestHandler } from '../src/transport.ts';
import { INVALID_PARAMS, invalidParams } from '../src/protocol.ts';

/** Build one transport over in-memory streams and collect its output frames. */
function harness(handler: RequestHandler = async () => ({ ok: true })) {
  const input = new PassThrough();
  const output = new PassThrough();
  const log: string[] = [];
  let ended = 0;
  const transport = new NdjsonTransport({
    input,
    output,
    log: (message) => log.push(message),
    onEnd: () => {
      ended += 1;
    },
  });
  const frames: Array<Record<string, unknown>> = [];
  let written = '';
  output.on('data', (chunk: Buffer) => {
    written += chunk.toString('utf8');
    let index = written.indexOf('\n');
    while (index >= 0) {
      frames.push(JSON.parse(written.slice(0, index)));
      written = written.slice(index + 1);
      index = written.indexOf('\n');
    }
  });
  transport.onRequest(handler);
  transport.start();
  return {
    input,
    transport,
    frames,
    log,
    endedCount: () => ended,
  };
}

/** Wait until `predicate` holds or fail the test. */
async function until(predicate: () => boolean, label: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2_000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('one request line produces one result frame', async () => {
  const h = harness(async (method, params) => ({ method, params }));
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping', params: { a: 1 } })}\n`);
  await until(() => h.frames.length === 1, 'response');
  assert.deepEqual(h.frames[0], { jsonrpc: '2.0', id: 7, result: { method: 'ping', params: { a: 1 } } });
});

test('frames split across chunks are reassembled', async () => {
  const h = harness();
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'x', method: 'ping' });
  h.input.write(payload.slice(0, 10));
  h.input.write(`${payload.slice(10)}\n`);
  await until(() => h.frames.length === 1, 'response');
  assert.equal(h.frames[0]!['id'], 'x');
});

test('handler rejections carry the JSON-RPC code they declare', async () => {
  const h = harness(async () => {
    throw invalidParams('boom');
  });
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'catalog' })}\n`);
  await until(() => h.frames.length === 1, 'response');
  assert.deepEqual(h.frames[0]!['error'], { code: INVALID_PARAMS, message: 'boom' });
});

test('malformed lines are ignored and logged, not fatal', async () => {
  const h = harness();
  h.input.write('not json\n');
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  await until(() => h.frames.length === 1, 'response');
  assert.equal(h.log.length, 1);
  assert.match(h.log[0]!, /not JSON/);
});

test('notifications and unsolicited responses are ignored', async () => {
  const h = harness();
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'cancel' })}\n`);
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} })}\n`);
  await until(() => h.log.length === 1, 'the ignored notification diagnostic');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(h.log[0]!, /ignoring client notification cancel/);
  assert.equal(h.frames.length, 0);
});

test('notify writes one newline-delimited frame and flush settles', async () => {
  const h = harness();
  h.transport.notify('event', { sessionId: 's', event: { type: 'session.ready', sessionId: 's' } });
  await h.transport.flush();
  assert.equal(h.frames.length, 1);
  assert.equal(h.frames[0]!['method'], 'event');
});

test('input end reports EOF once', async () => {
  const h = harness();
  h.input.end();
  await until(() => h.endedCount() === 1, 'EOF');
  assert.equal(h.endedCount(), 1);
});

test('close detaches the input so later frames are not dispatched', async () => {
  const h = harness();
  h.transport.close();
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.frames.length, 0);
});
