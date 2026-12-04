/**
 * Per-session bridge lifecycle over native DSH services.
 *
 * One `BridgeSession` owns exactly one unpublished-to-published DSH Agent, its
 * scoped MCP clients and system prompt contribution, its prompt/turn correlation,
 * and its permission and question forwarders. Nothing here reimplements agent
 * behavior: prompts go through `agent.followup`/`agent.steer`, cancellation
 * through `agent.cancel`, configuration through `agent.model` and the
 * `permissionPresets` service, and history through the session log.
 *
 * @module dsh-paseo-bridge/session
 */

import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { installModelSelection, type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent';
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval';
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions';
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm';
import { isImageAdmissionError, type ImageMediaType } from '@deepseek-ai/dsh-attachment';
import type { AgentCancelCause, AgentOptions } from '@deepseek-ai/dsh-agent';
import type { BridgeCommand, BridgePersistence } from './protocol.ts';
import type { BridgeConfigState, PromptPayload } from './protocol.ts';
import type { SessionConfigureChanges } from './protocol.ts';
import { invalidParams, internalError, type BridgeEvent, type BridgeMetric } from './protocol.ts';
import { currentMode, modelIdOf, readModels, readModes, readThinkingOptions, resolveModelRequest, resolveModeRequest, resolveThinkingOption, unionThinkingOptions } from './catalog.ts';
import { mountMcpServers, type PreapprovedTool } from './mcp.ts';
import { timelineItemsOf, turnStateOf, type RawSessionEvent } from './events.ts';

/** Raster formats the durable attachment store can hold for one prompt. */
const PROMPT_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Native session-level services the bridge composes into one agent scope. */
export interface SessionComposeOptions {
  ctx: Context;
  sessionId: string;
  cwd: string;
  /** Route fallback and output controls handed to the native agent factory. */
  agentOptions?: AgentOptions;
  systemPrompt?: string;
  mcpServers: Record<string, import('./protocol.ts').McpServer>;
}

/** One in-flight client prompt awaiting its turn. */
interface PendingPrompt {
  clientMessageId: string;
  messageId: string;
  turn?: number;
}

/** A pending permission question forwarded to the client. */
interface PendingApproval {
  settle(outcome: ApprovalOutcome): void;
}

/** A pending user question forwarded to the client. */
interface PendingQuestion {
  settle(answer: AskUserQuestionAnswer): void;
  fail(error: Error): void;
}

/** Bridge-visible state shared by the session module and the server. */
export interface SessionContext {
  notify(event: BridgeEvent): void;
  capabilities(): string[];
}

/** Compose one agent scope: model switching, MCP clients, and the system prompt. */
async function composeAgent(
  agentCtx: Context,
  options: SessionComposeOptions,
): Promise<void> {
  installModelSelection(agentCtx);
  const systemPrompt = options.systemPrompt;
  if (systemPrompt !== undefined && systemPrompt.length > 0) {
    const service = agentCtx.get('systemPrompt');
    service?.section({
      name: 'deployment:persona-suffix',
      order: 10200,
      text: systemPrompt,
      interpolate: false,
    });
  }
  await mountMcpServers(agentCtx, options.mcpServers, options.cwd);
}

/** One bridge session bound to one native DSH Agent. */
export class BridgeSession {
  private readonly ctx: Context;
  private readonly out: SessionContext;
  private readonly handle: AgentHandle;
  private readonly agentRef: Agent;
  private readonly persistence: BridgePersistence;
  private readonly pendingPrompts = new Map<string, PendingPrompt>();
  private readonly promptByMessage = new Map<string, PendingPrompt>();
  private readonly promptByTurn = new Map<number, PendingPrompt>();
  private readonly callNames = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly preapproved: Set<string>;
  /** Session lifetime signal; aborted by close so native commands stop waiting. */
  private readonly lifetime = new AbortController();
  private lastUsage: { inputTokens: number; outputTokens: number } | undefined;
  private closing: Promise<void> | undefined;
  private disposed = false;

  private constructor(
    ctx: Context,
    out: SessionContext,
    handle: AgentHandle,
    preapproved: Set<string>,
    persistence: BridgePersistence,
  ) {
    this.ctx = ctx;
    this.out = out;
    this.handle = handle;
    this.agentRef = handle.agent;
    this.preapproved = preapproved;
    this.persistence = persistence;
  }

  /** Compose a fresh persisted session around a new native agent. */
  static async create(options: SessionComposeOptions, out: SessionContext, signal?: AbortSignal): Promise<BridgeSession> {
    const handle = await options.ctx.agents.create({
      sessionId: options.sessionId as SessionId,
      meta: { cwd: options.cwd },
      ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
      ...(signal === undefined ? {} : { signal }),
      setup: (agentCtx) => composeAgent(agentCtx, options),
    });
    return new BridgeSession(options.ctx, out, handle, new Set(), persistenceOf(options.sessionId));
  }

  /** Restore a persisted DSH session and compose a fresh agent around it. */
  static async resume(options: SessionComposeOptions, out: SessionContext, signal?: AbortSignal): Promise<BridgeSession> {
    const handle = await options.ctx.agents.resume({
      resumeSessionId: options.sessionId as SessionId,
      ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
      ...(signal === undefined ? {} : { signal }),
      setup: (agentCtx) => composeAgent(agentCtx, options),
    });
    return new BridgeSession(options.ctx, out, handle, new Set(), persistenceOf(options.sessionId));
  }

  /** The native Agent driven by this bridge session. */
  get agent(): Agent {
    return this.agentRef;
  }

  /** The native Session whose log is the durable truth for this bridge session. */
  get session(): Session {
    return this.agentRef.session;
  }

  /** Replay committed timeline rows after a resume; Paseo needs them on reload. */
  replayHistory(): void {
    const events = this.session.snapshotEvents();
    // Paseo only primes provider history when its notification list is non-empty.
    this.out.notify({
      type: 'timeline.item',
      sessionId: this.sessionId,
      item: { type: 'notification', id: 'history-restored', level: 'info', message: 'History restored.' },
    });
    // Rebuild call names first so historical tool results can resolve their row.
    for (const event of events) {
      if (event.type !== 'tool/call') continue;
      const callId = event.data['callId'];
      const name = event.data['name'];
      if (typeof callId === 'string' && typeof name === 'string') {
        this.callNames.set(callId, name);
      }
    }
    for (const event of events) {
      for (const item of timelineItemsOf(event as unknown as RawSessionEvent, {
        clientMessageIdOf: (messageId) => this.promptByMessage.get(messageId)?.clientMessageId,
        callNameOf: (callId) => this.callNames.get(callId),
      })) {
        this.out.notify({ type: 'timeline.item', sessionId: this.sessionId, item });
      }
    }
  }

  /** The persistence token a client stores to resume this session. */
  get persistenceToken(): BridgePersistence {
    return this.persistence;
  }

  /** The session id shared by the bridge and the native session. */
  get sessionId(): string {
    return this.session.id as string;
  }

  /** Register MCP tools this session may use without asking the client. */
  setPreapproved(tools: readonly PreapprovedTool[]): void {
    this.preapproved.clear();
    for (const tool of tools) this.preapproved.add(tool.toolName);
  }

  /** Native slash commands registered for this exact agent. */
  commands(): BridgeCommand[] {
    const commands = this.ctx.get('commands');
    if (commands === undefined) return [];
    return commands.list(this.agentRef).map((command) => ({
      name: command.name,
      description: command.description,
      ...(command.input?.hint === undefined ? {} : { argumentHint: command.input.hint }),
    }));
  }

  /** Build the complete configuration state from live native services. */
  async config(): Promise<BridgeConfigState> {
    const models = await readModels(this.ctx);
    const modes = readModes(this.ctx);
    const selection = this.agentRef.model.current();
    const currentModel = selection === undefined ? undefined : modelIdOf(selection.provider, selection.model);
    const model = currentModel === undefined ? undefined : models.find((entry) => entry.id === currentModel);
    const thinkingOptions =
      model !== undefined
        ? (model.thinkingOptions ?? [])
        : selection === undefined
          ? unionThinkingOptions(models)
          : await readThinkingOptions(this.ctx, selection.provider, selection.model);
    const mode = currentMode(this.ctx, this.session);
    return {
      ...(currentModel === undefined ? {} : { model: currentModel }),
      ...(mode === undefined ? {} : { mode }),
      ...(selection?.reasoningEffort === undefined
        ? {}
        : { thinkingOption: String(selection.reasoningEffort) }),
      models,
      modes,
      thinkingOptions,
    };
  }

  /** Apply one provider/model/thinking/mode change and return the new state. */
  async configure(changes: SessionConfigureChanges): Promise<BridgeConfigState> {
    this.assertActive();
    if (changes.model !== undefined) {
      if (changes.model === null) throw invalidParams('model cannot be cleared');
      const models = await readModels(this.ctx);
      const target = resolveModelRequest(models, changes.model);
      const slash = target.id.indexOf('/');
      const provider = target.id.slice(0, slash);
      const model = target.id.slice(slash + 1);
      this.agentRef.model.select({ provider, model });
    }
    if (changes.thinkingOption !== undefined) {
      const current = this.agentRef.model.current();
      if (current === undefined) throw invalidParams('this session has no model selection');
      if (changes.thinkingOption === null) {
        this.agentRef.model.select({ provider: current.provider, model: current.model });
      } else {
        const id = modelIdOf(current.provider, current.model);
        const models = await readModels(this.ctx);
        const entry = models.find((candidate) => candidate.id === id);
        if (entry === undefined) throw invalidParams(`unknown model: ${id}`);
        const effort = resolveThinkingOption(entry, changes.thinkingOption);
        this.agentRef.model.select({ provider: current.provider, model: current.model, reasoningEffort: effort });
      }
    }
    if (changes.mode !== undefined) {
      if (changes.mode === null) throw invalidParams('mode cannot be cleared');
      const mode = resolveModeRequest(this.ctx, changes.mode);
      const presets = this.ctx.get('permissionPresets');
      presets?.set(this.session, mode);
    }
    if (changes.providerOptions !== undefined) {
      console.error('paseo-bridge: providerOptions are accepted but have no native DSH consumer');
    }
    const config = await this.config();
    this.out.notify({ type: 'session.config', sessionId: this.sessionId, config });
    return config;
  }

  /** Queue one client prompt and return its admission identity. */
  async prompt(payload: PromptPayload): Promise<{ turnId?: string }> {
    this.assertActive();
    if (payload.input.type === 'command') {
      return this.runCommand(payload);
    }
    if (this.pendingPrompts.has(payload.clientMessageId)) {
      throw invalidParams(`a prompt is already in flight for clientMessageId: ${payload.clientMessageId}`);
    }
    const message = await this.buildUserMessage(payload);
    const pending: PendingPrompt = { clientMessageId: payload.clientMessageId, messageId: message.id };
    this.pendingPrompts.set(payload.clientMessageId, pending);
    this.promptByMessage.set(message.id, pending);
    try {
      if (payload.delivery === 'steer') this.agentRef.steer(message);
      else this.agentRef.followup(message);
    } catch (error) {
      this.forgetPrompt(pending);
      throw internalError(`the prompt was not queued: ${errorMessage(error)}`);
    }
    return {};
  }

  /** Run one native slash command through the DSH command registry. */
  private async runCommand(payload: PromptPayload): Promise<Record<string, never>> {
    const input = payload.input;
    if (input.type !== 'command') throw internalError('unreachable command payload');
    const commands = this.ctx.get('commands');
    if (commands === undefined) {
      throw invalidParams('this composition mounts no command registry, so command input is unsupported');
    }
    const line = `/${input.name}${input.arguments.length > 0 ? ` ${input.arguments}` : ''}`;
    const execution = await commands.execute(this.agentRef, line, [], this.lifetime.signal);
    if (execution === undefined) {
      throw invalidParams(`unknown or malformed command: ${line}`);
    }
    this.out.notify({
      type: 'timeline.item',
      sessionId: this.sessionId,
      item: {
        type: 'notification',
        id: `command:${execution.commandId}`,
        level: execution.result.kind === 'error' ? 'error' : 'info',
        message: execution.result.text ?? execution.result.kind,
      },
    });
    // A command may change the permission preset; publish the fresh config so the
    // client's mode control follows the native state without a separate reload.
    const config = await this.config();
    this.out.notify({ type: 'session.config', sessionId: this.sessionId, config });
    // Commands create no turn; `completed` lets the client synthesize command completion.
    this.out.notify({
      type: 'session.prompt_result',
      sessionId: this.sessionId,
      clientMessageId: payload.clientMessageId,
      result: { type: 'completed' },
    });
    return {};
  }

  /** Build one native user message from bridge prompt content. */
  private async buildUserMessage(payload: PromptPayload): Promise<ReturnType<typeof createUserMessage>> {
    const input = payload.input;
    if (input.type !== 'message') throw internalError('unreachable message payload');
    const hasImage = input.content.some((block) => block.type === 'image');
    let content: ContentBlock[];
    if (!hasImage) {
      content = input.content.map((block) => ({ type: 'text', text: block.type === 'text' ? block.text : '' }));
    } else {
      const attachments = this.ctx.get('attachments');
      if (attachments === undefined) {
        throw invalidParams('this composition mounts no attachment store, so image input is unsupported');
      }
      for (const block of input.content) {
        if (block.type === 'image' && !PROMPT_IMAGE_MEDIA_TYPES.has(block.mimeType)) {
          throw invalidParams(`image mimeType must be image/png, image/jpeg, image/webp, or image/gif: ${block.mimeType}`);
        }
      }
      const parts = input.content.map((block) =>
        block.type === 'text'
          ? { type: 'text' as const, text: block.text }
          : {
              type: 'image' as const,
              mediaType: block.mimeType as ImageMediaType,
              data: block.data,
            },
      );
      let admitted;
      try {
        admitted = await attachments.admitPromptContent(parts);
      } catch (error) {
        throw invalidParams(
          isImageAdmissionError(error) ? error.message : 'the prompt image batch was refused',
        );
      }
      content = admitted.map((part): ContentBlock => {
        if (part.type === 'text') return { type: 'text', text: part.text };
        if (part.type === 'image') return { type: 'image', attachment: part.attachment };
        throw invalidParams('file prompt content is not supported by this bridge');
      });
    }
    if (!content.some((block) => block.type !== 'text' || block.text.trim().length > 0)) {
      throw invalidParams('prompt content must not be empty');
    }
    return createUserMessage({ content, source: { kind: 'user' } });
  }

  /** Cancel the session's active work with the native cancellation path. */
  cancel(): void {
    this.assertActive();
    const cause: AgentCancelCause = { kind: 'user' };
    this.agentRef.cancel(cause);
    // A prompt whose turn never started will never settle through `turn/end`.
    const unclaimed = [...this.pendingPrompts.values()].filter((pending) => pending.turn === undefined);
    if (unclaimed.length > 0) {
      void this.agentRef.whenIdle().then(() => {
        for (const pending of unclaimed) {
          // A turn may still have claimed the message while we waited for idle.
          if (this.pendingPrompts.get(pending.clientMessageId) !== pending) continue;
          if (pending.turn !== undefined) continue;
          this.forgetPrompt(pending);
          this.settlePrompt(pending, {
            type: 'failed',
            error: { message: 'the prompt was canceled before its turn started' },
          });
        }
      });
    }
  }

  /** Project one committed session event into bridge notifications. */
  onSessionEvent(event: RawSessionEvent): void {
    if (this.disposed) return;
    if (event.type === 'assistant/message') {
      const usage = event.data['usage'] as { inputTokens?: number; outputTokens?: number } | undefined;
      if (usage !== undefined && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') {
        this.lastUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
      }
    }
    if (event.type === 'tool/call') {
      const callId = event.data['callId'];
      const name = event.data['name'];
      if (typeof callId === 'string' && typeof name === 'string') this.callNames.set(callId, name);
    }
    if (event.type === 'turn/start') {
      const turn = event.data['turn'];
      if (typeof turn === 'number') {
        this.lastUsage = undefined;
        this.out.notify({ type: 'session.turn', sessionId: this.sessionId, turnId: String(turn), state: 'started' });
      }
    }
    for (const item of timelineItemsOf(event, {
      clientMessageIdOf: (messageId) => this.promptByMessage.get(messageId)?.clientMessageId,
      callNameOf: (callId) => this.callNames.get(callId),
    })) {
      this.out.notify({ type: 'timeline.item', sessionId: this.sessionId, item });
    }
    if (event.type === 'turn/end') {
      this.finishTurn(event);
    }
  }

  /** Correlate a claimed inbox message with its turn. */
  onInboxClaimed(messageId: string, turn: number): void {
    const pending = this.promptByMessage.get(messageId);
    if (pending === undefined) return;
    pending.turn = turn;
    this.promptByTurn.set(turn, pending);
  }

  /** Settle a prompt whose queued message was discarded by cancellation. */
  onInboxDiscarded(messages: readonly { id?: string }[]): void {
    for (const message of messages) {
      if (typeof message.id !== 'string') continue;
      const pending = this.promptByMessage.get(message.id);
      if (pending === undefined) continue;
      if (pending.turn !== undefined) continue;
      this.forgetPrompt(pending);
      this.settlePrompt(pending, { type: 'failed', error: { message: 'the prompt was canceled before its turn started' } });
    }
  }

  /** Report a live agent failure the log cannot attribute to a turn ending. */
  onAgentError(error: unknown): void {
    if (this.disposed) return;
    this.out.notify({
      type: 'session.runtime_failed',
      sessionId: this.sessionId,
      error: { message: errorMessage(error) },
    });
  }

  /** Ask the client to decide one native approval request. */
  requestApproval(request: {
    toolName: string;
    callId?: string;
    reason?: string;
    displayReason?: { en: string;[locale: string]: string };
    signal?: AbortSignal;
  }): Promise<ApprovalOutcome> {
    if (this.closing !== undefined || this.disposed) return Promise.resolve('cancelled');
    if (this.preapproved.has(request.toolName)) return Promise.resolve('allowed-once');
    const requestId = randomUUID();
    return new Promise<ApprovalOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: ApprovalOutcome): void => {
        if (settled) return;
        settled = true;
        this.pendingApprovals.delete(requestId);
        request.signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = (): void => settle('cancelled');
      this.pendingApprovals.set(requestId, { settle });
      if (request.signal?.aborted === true) {
        settle('cancelled');
        return;
      }
      request.signal?.addEventListener('abort', onAbort, { once: true });
      this.out.notify({
        type: 'permission.request',
        requestId,
        sessionId: this.sessionId,
        name: request.toolName,
        title: request.toolName,
        ...(request.displayReason?.en === undefined ? {} : { description: request.displayReason.en }),
        ...(request.reason === undefined ? {} : { detail: request.reason }),
        ...(request.callId === undefined ? {} : { input: { callId: request.callId } }),
        actions: [
          { id: 'allow', label: 'Allow once' },
          { id: 'reject', label: 'Reject' },
        ],
      });
    });
  }

  /** Answer one forwarded permission request. Returns false for a stale id. */
  respondPermission(requestId: string, decision: 'allow' | 'reject'): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (pending === undefined) return false;
    pending.settle(decision === 'allow' ? 'allowed-once' : 'rejected');
    return true;
  }

  /** Ask the client to answer one native user question. */
  requestQuestions(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    const requestId = randomUUID();
    const signal = request.signal;
    return new Promise<AskUserQuestionAnswer>((resolvePromise, rejectPromise) => {
      let settled = false;
      const settle = (answer: AskUserQuestionAnswer): void => {
        if (settled) return;
        settled = true;
        this.pendingQuestions.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(answer);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        this.pendingQuestions.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(error);
      };
      const onAbort = (): void =>
        fail(new UserQuestionError('the bridge session withdrew the question', 'ASK_ABORTED'));
      this.pendingQuestions.set(requestId, { settle, fail });
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.out.notify({
        type: 'question.request',
        requestId,
        sessionId: this.sessionId,
        questions: request.questions as unknown[],
      });
    });
  }

  /** Answer one forwarded user question, or cancel it with `{ cancelled: true }`. */
  respondQuestion(requestId: string, result: unknown): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (pending === undefined) return false;
    if (isCancelledAnswer(result)) {
      pending.fail(new UserQuestionError('the client cancelled the question', 'ASK_CANCELLED'));
      return true;
    }
    pending.settle(parseQuestionAnswer(result));
    return true;
  }

  /** Cancel, drain, flush, and dispose this session once. */
  close(detail: string): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closing = this.performClose(detail);
    return this.closing;
  }

  private async performClose(detail: string): Promise<void> {
    const failures: unknown[] = [];
    this.lifetime.abort(new Error('the bridge session closed'));
    this.agentRef.cancel({ kind: 'user' });
    for (const pending of [...this.pendingPrompts.values()]) {
      this.forgetPrompt(pending);
      this.settlePrompt(pending, { type: 'failed', error: { message: detail.length === 0 ? 'the session closed' : detail } });
    }
    for (const approval of [...this.pendingApprovals.values()]) approval.settle('cancelled');
    for (const question of [...this.pendingQuestions.values()]) {
      question.fail(new UserQuestionError('the bridge session closed', 'ASK_ABORTED'));
    }
    try {
      await this.agentRef.whenIdle();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.ctx.get('subagents')?.drainDescendants([this.agentRef]);
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.ctx.sessions.flush(this.session);
    } catch (error) {
      failures.push(error);
    }
    this.disposed = true;
    try {
      await this.handle.dispose();
    } catch (error) {
      failures.push(error);
    }
    this.out.notify({ type: 'session.closed', sessionId: this.sessionId });
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `session teardown failed: ${failures.map(errorMessage).join('; ')}`);
    }
  }

  private finishTurn(event: RawSessionEvent): void {
    const turn = event.data['turn'];
    if (typeof turn !== 'number') return;
    const reason = event.data['reason'];
    const outcome = turnStateOf(reason);
    const metrics: BridgeMetric[] =
      this.lastUsage === undefined
        ? []
        : [
            { label: 'input tokens', value: this.lastUsage.inputTokens },
            { label: 'output tokens', value: this.lastUsage.outputTokens },
          ];
    this.out.notify({
      type: 'session.turn',
      sessionId: this.sessionId,
      turnId: String(turn),
      state: outcome.state,
      ...(metrics.length === 0 ? {} : { metrics }),
    });
    if (metrics.length > 0) {
      this.out.notify({ type: 'session.metrics', sessionId: this.sessionId, metrics });
    }
    const pending = this.promptByTurn.get(turn);
    if (pending === undefined) return;
    this.forgetPrompt(pending);
    if (outcome.state === 'failed') {
      this.settlePrompt(pending, {
        type: 'failed',
        error: { message: outcome.message ?? 'the turn failed' },
      });
      return;
    }
    this.settlePrompt(pending, { type: 'turn', turnId: String(turn) });
  }

  private settlePrompt(
    pending: PendingPrompt,
    result: { type: 'turn'; turnId: string } | { type: 'failed'; error: { message: string } },
  ): void {
    this.out.notify({
      type: 'session.prompt_result',
      sessionId: this.sessionId,
      clientMessageId: pending.clientMessageId,
      result,
    });
  }

  private forgetPrompt(pending: PendingPrompt): void {
    this.pendingPrompts.delete(pending.clientMessageId);
    this.promptByMessage.delete(pending.messageId);
    if (pending.turn !== undefined) this.promptByTurn.delete(pending.turn);
  }

  private assertActive(): void {
    if (this.disposed || this.closing !== undefined) {
      throw invalidParams(`session is closing: ${this.sessionId}`);
    }
  }
}

/** Build the persistence token for one session id. */
function persistenceOf(sessionId: string): BridgePersistence {
  return { version: 1, data: { sessionId } };
}

/** Error message of an unknown thrown value. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Whether a question reply withdraws the question instead of answering it. */
function isCancelledAnswer(result: unknown): boolean {
  return result !== null && typeof result === 'object' && (result as { cancelled?: unknown }).cancelled === true;
}

/** Validate one client question answer batch. */
function parseQuestionAnswer(result: unknown): AskUserQuestionAnswer {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw invalidParams('question result must be an object with an answers array');
  }
  const answers = (result as { answers?: unknown }).answers;
  if (!Array.isArray(answers)) throw invalidParams('question result must carry an answers array');
  const parsed = answers.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') {
      throw invalidParams(`question result answers[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    const id = record['id'];
    const selected = record['selected'];
    if (typeof id !== 'string') throw invalidParams(`question result answers[${index}].id must be a string`);
    if (!Array.isArray(selected) || selected.some((value) => typeof value !== 'string')) {
      throw invalidParams(`question result answers[${index}].selected must be a string array`);
    }
    const custom = record['custom'];
    if (custom !== undefined && typeof custom !== 'string') {
      throw invalidParams(`question result answers[${index}].custom must be a string`);
    }
    return {
      id,
      selected: selected as string[],
      ...(custom === undefined ? {} : { custom }),
    };
  });
  return { answers: parsed };
}
