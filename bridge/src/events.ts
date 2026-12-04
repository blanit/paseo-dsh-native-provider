/**
 * Normalization of committed DSH session events into bridge timeline items.
 *
 * Only facts DSH committed to the session log become timeline items. Plugin-owned
 * event records (`todo/write`, `compaction/*`, `plugin:*`) are read structurally
 * because they are merge-extensible and may be absent from a lean composition.
 *
 * @module dsh-paseo-bridge/events
 */

import type { BridgeTimelineItem, BridgeTodoEntry } from './protocol.ts';

/** Structural view of a committed session event without the closed event map. */
export interface RawSessionEvent {
  type: string;
  seq: number;
  data: Record<string, unknown>;
}

/** Presentation of one assistant/reasoning content block. */
interface ContentBlockView {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: string;
}

/** Read a text payload from a block list, ignoring non-text blocks. */
function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  let text = '';
  for (const block of blocks as ContentBlockView[]) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
    }
  }
  return text;
}

/** Read a reasoning payload from a block list. */
function reasoningOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  let text = '';
  for (const block of blocks as ContentBlockView[]) {
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      text += block.text;
    }
  }
  return text;
}

/** Parse model-produced tool arguments, keeping malformed JSON visible as text. */
export function parseToolArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Message identity of an event payload, when it carries one. */
function messageIdOf(data: Record<string, unknown>): string | undefined {
  const message = data['message'];
  if (message !== null && typeof message === 'object') {
    const id = (message as { id?: unknown }).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/** Read a todo snapshot, tolerating a plugin build that omits optional fields. */
function todoEntries(data: Record<string, unknown>): BridgeTodoEntry[] {
  const todos = data['todos'];
  if (!Array.isArray(todos)) return [];
  const entries: BridgeTodoEntry[] = [];
  for (const todo of todos) {
    if (todo === null || typeof todo !== 'object') continue;
    const entry = todo as Record<string, unknown>;
    if (typeof entry['text'] !== 'string') continue;
    entries.push({
      text: entry['text'],
      completed: entry['completed'] === true,
      ...(typeof entry['id'] === 'string' ? { id: entry['id'] } : {}),
      ...(typeof entry['status'] === 'string' ? { status: entry['status'] } : {}),
      ...(typeof entry['activeForm'] === 'string' ? { activeForm: entry['activeForm'] } : {}),
    });
  }
  return entries;
}

/** Inputs the timeline projection needs from its owning session. */
export interface TimelineContext {
  /** Map a durable message id back to the client message that submitted it, when known. */
  clientMessageIdOf(messageId: string): string | undefined;
  /** Resolve the tool name recorded for one call identity, when known. */
  callNameOf(callId: string): string | undefined;
}

/**
 * Project one committed session event into ordered timeline items.
 * @param event - committed event read structurally.
 * @param context - owning-session correlation state.
 * @returns zero or more items in presentation order.
 */
export function timelineItemsOf(event: RawSessionEvent, context: TimelineContext): BridgeTimelineItem[] {
  const data = event.data ?? {};
  switch (event.type) {
    case 'user/message': {
      // DSH stores the UserMessage directly in `data`; older fixtures wrap it in `message`.
      const candidate = (data['message'] ?? data) as { id?: string; source?: { kind?: string } } | undefined;
      if (candidate === undefined || typeof candidate.id !== 'string') return [];
      const messageId = candidate.id;
      if (candidate.source?.kind !== 'user') return [];
      const clientMessageId = context.clientMessageIdOf(messageId);
      return [
        {
          type: 'user_message',
          id: messageId,
          text: textOf((candidate as unknown as { content?: unknown }).content),
          ...(clientMessageId === undefined ? {} : { clientMessageId }),
        },
      ];
    }
    case 'assistant/message': {
      const id = messageIdOf(data);
      if (id === undefined) return [];
      const content = (data['message'] as { content?: unknown } | undefined)?.content;
      const items: BridgeTimelineItem[] = [];
      const reasoning = reasoningOf(content);
      if (reasoning.length > 0) items.push({ type: 'reasoning', id, text: reasoning });
      const text = textOf(content);
      if (text.length > 0) items.push({ type: 'assistant_message', id, text });
      return items;
    }
    case 'tool/call': {
      const callId = data['callId'];
      const name = data['name'];
      if (typeof callId !== 'string' || typeof name !== 'string') return [];
      return [
        {
          type: 'tool_call',
          id: callId,
          callId,
          name,
          status: 'running',
          input: parseToolArguments(data['arguments']),
        },
      ];
    }
    case 'tool/result': {
      const message = data['message'] as
        | { toolCallId?: string; content?: unknown; isError?: boolean }
        | undefined;
      if (message === undefined || typeof message.toolCallId !== 'string') return [];
      const failure = data['error'] as { reason?: string; name?: string } | undefined;
      const failed = message.isError === true;
      const output = textOf(message.content);
      return [
        {
          type: 'tool_call',
          id: message.toolCallId,
          callId: message.toolCallId,
          name: context.callNameOf(message.toolCallId) ?? '',
          status: failed ? 'failed' : 'completed',
          ...(output.length === 0 ? {} : { output }),
          ...(failed
            ? { error: failure?.reason ?? failure?.name ?? (output.length === 0 ? 'tool failed' : output) }
            : {}),
        },
      ];
    }
    case 'todo/write': {
      const items = todoEntries(data);
      if (items.length === 0) return [];
      return [{ type: 'todo', id: `todo:${event.seq}`, items }];
    }
    case 'compaction/start':
      return [
        {
          type: 'compaction',
          id: `compaction:${String(data['compactionId'] ?? event.seq)}`,
          status: 'loading',
        },
      ];
    case 'compaction/summary': {
      const usage = data['usage'] as { inputTokens?: number } | undefined;
      return [
        {
          type: 'compaction',
          id: `compaction:${String(data['compactionId'] ?? event.seq)}`,
          status: 'completed',
          trigger: 'manual',
          ...(typeof usage?.inputTokens === 'number' ? { preTokens: usage.inputTokens } : {}),
        },
      ];
    }
    default:
      return [];
  }
}

/** Whether a session event carries a turn boundary the bridge mirrors. */
export function isTurnEvent(event: RawSessionEvent): boolean {
  return event.type === 'turn/start' || event.type === 'turn/end';
}

/** Map a native turn ending to the bridge turn state. */
export function turnStateOf(reason: unknown): { state: 'completed' | 'failed' | 'canceled'; message?: string } {
  if (reason === null || typeof reason !== 'object') return { state: 'completed' };
  const kind = (reason as { kind?: string }).kind;
  switch (kind) {
    case 'completed':
    case 'max-tokens':
      return { state: 'completed' };
    case 'aborted':
    case 'interrupted':
      return { state: 'canceled' };
    case 'blocked':
      return { state: 'failed', message: 'the turn was blocked' };
    case 'error': {
      const failure = (reason as { error?: { message?: string } }).error;
      return { state: 'failed', message: failure?.message ?? 'the turn failed' };
    }
    default:
      return { state: 'completed' };
  }
}
