/** Timeline projection tests over committed session events. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseToolArguments, timelineItemsOf, turnStateOf, type RawSessionEvent } from '../src/events.ts';

const noNames = {
  clientMessageIdOf: () => undefined,
  callNameOf: () => undefined,
};

/** Build one structurally typed session event. */
function event(type: string, data: Record<string, unknown>, seq = 1): RawSessionEvent {
  return { type, seq, data };
}

test('a human user message becomes one user_message item', () => {
  const items = timelineItemsOf(
    event('user/message', {
      message: { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    }),
    { clientMessageIdOf: () => 'c1', callNameOf: () => undefined },
  );
  assert.deepEqual(items, [{ type: 'user_message', id: 'm1', text: 'hello', clientMessageId: 'c1' }]);
});

test('a directly stored DSH user message is replayed too', () => {
  const items = timelineItemsOf(
    event('user/message', {
      id: 'm2',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'direct' }],
    }),
    noNames,
  );
  assert.deepEqual(items, [{ type: 'user_message', id: 'm2', text: 'direct' }]);
});

test('synthetic user context is not presented as a user message', () => {
  const items = timelineItemsOf(
    event('user/message', {
      message: { id: 'm1', role: 'user', source: { kind: 'goal-round' }, content: [{ type: 'text', text: 'round' }] },
    }),
    noNames,
  );
  assert.deepEqual(items, []);
});

test('an assistant message yields reasoning before text under one id', () => {
  const items = timelineItemsOf(
    event('assistant/message', {
      message: {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'answer' },
        ],
      },
    }),
    noNames,
  );
  assert.deepEqual(items, [
    { type: 'reasoning', id: 'a1', text: 'thinking' },
    { type: 'assistant_message', id: 'a1', text: 'answer' },
  ]);
});

test('tool calls and results share the call id and keep the tool name', () => {
  const started = timelineItemsOf(
    event('tool/call', { callId: 'c9', name: 'echo', arguments: '{"text":"x"}' }),
    noNames,
  );
  assert.deepEqual(started, [
    { type: 'tool_call', id: 'c9', callId: 'c9', name: 'echo', status: 'running', input: { text: 'x' } },
  ]);
  const finished = timelineItemsOf(
    event('tool/result', {
      message: { role: 'tool', toolCallId: 'c9', content: [{ type: 'text', text: 'echo: x' }] },
    }),
    { clientMessageIdOf: () => undefined, callNameOf: () => 'echo' },
  );
  assert.deepEqual(finished, [
    { type: 'tool_call', id: 'c9', callId: 'c9', name: 'echo', status: 'completed', output: 'echo: x' },
  ]);
});

test('a failed tool result carries its reason', () => {
  const items = timelineItemsOf(
    event('tool/result', {
      message: { role: 'tool', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'denied' }] },
      error: { name: 'ToolError', code: 'DENIED', reason: 'denied by sandbox' },
    }),
    noNames,
  );
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.type, 'tool_call');
  if (item.type === 'tool_call') {
    assert.equal(item.status, 'failed');
    assert.equal(item.error, 'denied by sandbox');
  }
});

test('malformed tool arguments stay visible instead of being dropped', () => {
  assert.equal(parseToolArguments('{not json'), '{not json');
  assert.deepEqual(parseToolArguments('{"a":1}'), { a: 1 });
});

test('a todo snapshot becomes one todo item', () => {
  const items = timelineItemsOf(
    event('todo/write', {
      todos: [
        { id: '1', text: 'first', completed: true, status: 'completed' },
        { text: 'second', completed: false },
        { completed: false },
      ],
    }, 4),
    noNames,
  );
  assert.deepEqual(items, [
    {
      type: 'todo',
      id: 'todo:4',
      items: [
        { text: 'first', completed: true, id: '1', status: 'completed' },
        { text: 'second', completed: false },
      ],
    },
  ]);
});

test('compaction start and summary share one id', () => {
  const loading = timelineItemsOf(event('compaction/start', { compactionId: 'k1', turn: null }), noNames);
  const done = timelineItemsOf(event('compaction/summary', { compactionId: 'k1', usage: { inputTokens: 120 } }), noNames);
  assert.deepEqual(loading, [{ type: 'compaction', id: 'compaction:k1', status: 'loading' }]);
  assert.deepEqual(done, [{ type: 'compaction', id: 'compaction:k1', status: 'completed', trigger: 'manual', preTokens: 120 }]);
});

test('unrelated events produce no timeline items', () => {
  assert.deepEqual(timelineItemsOf(event('step/start', { turn: 1, step: 1 }), noNames), []);
  assert.deepEqual(timelineItemsOf(event('request/header', { header: {} }), noNames), []);
});

test('turn endings map to the bridge turn states', () => {
  assert.equal(turnStateOf({ kind: 'completed' }).state, 'completed');
  assert.equal(turnStateOf({ kind: 'max-tokens' }).state, 'completed');
  assert.equal(turnStateOf({ kind: 'aborted' }).state, 'canceled');
  assert.equal(turnStateOf({ kind: 'interrupted' }).state, 'canceled');
  assert.equal(turnStateOf({ kind: 'blocked' }).state, 'failed');
  assert.equal(turnStateOf({ kind: 'error', error: { message: 'boom' } }).message, 'boom');
  assert.equal(turnStateOf(undefined).state, 'completed');
});
