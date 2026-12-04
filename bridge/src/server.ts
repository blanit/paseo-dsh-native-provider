/**
 * Bridge server: JSON-RPC v1 method dispatch over live DSH services.
 *
 * The server owns the session map, the native event subscriptions, and the
 * capability answer. Every method either delegates to a native DSH service or
 * reports a truthful JSON-RPC error; unsupported features are named in
 * `capabilities` instead of being emulated.
 *
 * @module dsh-paseo-bridge/server
 */

import { isAbsolute, resolve as resolvePath } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
// Type-only imports register the native `Context` augmentations this module reads.
import type {} from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-commands';
import type {} from '@deepseek-ai/dsh-permission-presets';
import type {} from '@deepseek-ai/dsh-session-persistence';
import type {} from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-user-approval';
import type {} from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-agent-default-model';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval';
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions';
import {
  EVENT_METHOD,
  PROTOCOL_VERSION,
  SERVER_NAME,
  asParams,
  internalError,
  invalidParams,
  parseCatalog,
  parseInitialize,
  parsePermissionResponse,
  parseQuestionResponse,
  parseSessionConfigure,
  parseSessionId,
  parseSessionList,
  parseSessionOpen,
  parseSessionPrompt,
  parseSessionResume,
  permissionDecisionOf,
  type BridgeConfigState,
  type BridgeEvent,
  type CatalogResult,
  type InitializeResult,
  type SessionListResult,
  type SessionOpenResult,
  type SessionResumeResult,
} from './protocol.ts';
import { readModels, readModes, unionThinkingOptions, resolveModelRequest, resolveThinkingOption } from './catalog.ts';
import { preapprovedToolNames } from './mcp.ts';
import { BridgeSession } from './session.ts';

/** Outbound notification surface the server writes through. */
export interface ServerTransport {
  notify(method: string, params: object): void;
}

/** Server construction options. */
export interface BridgeServerOptions {
  ctx: Context;
  transport: ServerTransport;
  /** Bridge package version reported by `initialize`. */
  version: string;
  /** Configured default model id (`"<provider>/<model>"`), when any. */
  defaultModel?: string;
  /** Configured default mode id, when any. */
  defaultMode?: string;
  /** Called once after a `shutdown` reply is written. */
  onShutdown(): void;
}

/** One live session record owned by the server. */
interface OpenSession {
  readonly bridge: BridgeSession;
  readonly cwd: string;
  readonly title?: string;
}

/** JSON-RPC v1 bridge server. */
export class BridgeServer {
  private readonly ctx: Context;
  private readonly transport: ServerTransport;
  private readonly version: string;
  private readonly defaultModel: string | undefined;
  private readonly defaultMode: string | undefined;
  private readonly onShutdown: () => void;
  private readonly sessions = new Map<string, OpenSession>();
  private readonly disposers: Array<() => void> = [];
  private initialized = false;
  private closed = false;
  private shuttingDown = false;

  constructor(options: BridgeServerOptions) {
    this.ctx = options.ctx;
    this.transport = options.transport;
    this.version = options.version;
    this.defaultModel = options.defaultModel;
    this.defaultMode = options.defaultMode;
    this.onShutdown = options.onShutdown;
  }

  /** Subscribe to native services; returns the disposer owner. */
  start(): void {
    this.disposers.push(
      this.ctx.on('session/event', (session, event) => {
        const record = this.sessions.get(String(session.header.id));
        if (record === undefined || record.bridge.session !== session) return;
        record.bridge.onSessionEvent(event as never);
      }),
      this.ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        const record = this.sessions.get(String(agent.session.id));
        if (record === undefined || record.bridge.agent !== agent) return;
        record.bridge.onInboxClaimed(String(message.id), turn);
      }),
      this.ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        const record = this.sessions.get(String(agent.session.id));
        if (record === undefined || record.bridge.agent !== agent) return;
        record.bridge.onInboxDiscarded([message as { id?: string }]);
      }),
      this.ctx.on('agent/error', ({ agent, error }) => {
        const record = this.sessions.get(String(agent.session.id));
        if (record === undefined || record.bridge.agent !== agent) return;
        record.bridge.onAgentError(error);
      }),
      this.ctx.on('approval/request', (request, next) => {
        const record = this.sessions.get(String(request.agent.session.id));
        if (record === undefined || record.bridge.agent !== request.agent) return next();
        return record.bridge.requestApproval({
          toolName: request.toolName,
          ...(request.callId === undefined ? {} : { callId: String(request.callId) }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        }) as Promise<ApprovalOutcome>;
      }),
      this.ctx.on('user-questions/request', async (request, next) => {
        const agent = request.agent;
        if (agent === undefined) return next();
        const record = this.sessions.get(String(agent.session.id));
        if (record === undefined || record.bridge.agent !== agent) return next();
        return record.bridge.requestQuestions(request) as Promise<AskUserQuestionAnswer>;
      }),
    );
  }

  /** Dispatch one inbound request; a rejection becomes a JSON-RPC error. */
  async handle(method: string, rawParams: unknown): Promise<unknown> {
    const params = asParams(rawParams);
    if (this.shuttingDown && method !== 'shutdown') {
      throw internalError('the bridge is shutting down');
    }
    if (method === 'initialize') return this.initialize(parseInitialize(params));
    if (method === 'shutdown') return this.shutdown();
    if (!this.initialized) throw internalError('the bridge is not initialized: send initialize first');
    switch (method) {
      case 'catalog':
        return this.catalog(parseCatalog(params));
      case 'session/open':
        return this.open(parseSessionOpen(params));
      case 'session/resume':
        return this.resume(parseSessionResume(params));
      case 'session/prompt':
        return this.prompt(parseSessionPrompt(params));
      case 'session/cancel':
        return this.cancel(parseSessionId(params));
      case 'session/configure':
        return this.configure(parseSessionConfigure(params));
      case 'session/close':
        return this.close(parseSessionId(params));
      case 'session/list':
        return this.list(parseSessionList(params));
      case 'permission/respond': {
        const { requestId, response } = parsePermissionResponse(params);
        return this.respondPermission(requestId, response);
      }
      case 'question/respond': {
        const { requestId, result } = parseQuestionResponse(params);
        return this.respondQuestion(requestId, result);
      }
      default:
        throw invalidParams(`unknown method: ${method}`);
    }
  }

  /** Capabilities this composition can truthfully serve. */
  capabilities(): string[] {
    // The dotted aliases are the feature names the Paseo provider negotiates on;
    // the plain names stay for diagnostics and for simple clients.
    const capabilities = [
      'catalog',
      'session/open',
      'session/prompt',
      'session/cancel',
      'session/close',
      'session/configure',
      'session/resume',
      'session/list',
      'timeline',
      'turn',
      'mcp',
      'thinking',
      'prompt.steer',
      'permission.tool_policy',
      'session.configure.model',
      'session.configure.thinking',
      'session.resume.context',
    ];
    if (this.ctx.get('systemPrompt') !== undefined) capabilities.push('system-prompt');
    if (this.ctx.get('approval') !== undefined) capabilities.push('permission');
    if (this.ctx.get('userQuestions') !== undefined) capabilities.push('question');
    if (this.ctx.get('commands') !== undefined) capabilities.push('commands');
    if (this.ctx.get('attachments') !== undefined) capabilities.push('image-input');
    if (this.ctx.get('permissionPresets') !== undefined) capabilities.push('modes');
    if (this.ctx.get('sessionPersistence') !== undefined) capabilities.push('persistence');
    return capabilities;
  }

  /** Close every session and release subscriptions once. */
  async shutdown(): Promise<Record<string, never>> {
    this.shuttingDown = true;
    await this.teardown();
    this.onShutdown();
    return {};
  }

  /** Dispose all sessions and listeners; safe to call more than once. */
  async teardown(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      for (const dispose of this.disposers.splice(0)) dispose();
    }
    const records = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(records.map((record) => record.bridge.close('the bridge is shutting down')));
  }

  private initialize(params: { protocolVersion: number; cwd?: string }): InitializeResult {
    if (params.protocolVersion !== PROTOCOL_VERSION) {
      throw invalidParams(
        `unsupported protocolVersion ${params.protocolVersion}; this bridge serves version ${PROTOCOL_VERSION}`,
      );
    }
    this.initialized = true;
    return {
      serverInfo: { name: SERVER_NAME, version: this.version },
      protocolVersion: PROTOCOL_VERSION,
      capabilities: this.capabilities(),
    };
  }

  private async catalog(params: { cwd: string }): Promise<CatalogResult> {
    this.assertCwd(params.cwd);
    const models = await readModels(this.ctx);
    const modes = readModes(this.ctx);
    const presets = this.ctx.get('permissionPresets');
    const fallback = this.defaultSelection();
    const candidates = [
      this.defaultModel,
      fallback === undefined ? undefined : `${fallback.provider}/${fallback.model}`,
      models[0]?.id,
    ];
    const defaultModel = candidates.find(
      (candidate) => candidate !== undefined && models.some((model) => model.id === candidate),
    );
    const defaultMode =
      this.defaultMode !== undefined && modes.some((mode) => mode.id === this.defaultMode)
        ? this.defaultMode
        : presets?.defaultPreset;
    const defaultThinkingOption = models
      .find((model) => model.id === defaultModel)
      ?.thinkingOptions?.[0]?.id;
    return {
      models,
      modes,
      thinkingOptions: unionThinkingOptions(models),
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(defaultMode === undefined ? {} : { defaultMode }),
      ...(defaultThinkingOption === undefined ? {} : { defaultThinkingOption }),
    };
  }

  private async open(params: ReturnType<typeof parseSessionOpen>): Promise<SessionOpenResult> {
    this.assertCwd(params.cwd);
    if (this.sessions.has(params.sessionId)) {
      throw invalidParams(`session is already open: ${params.sessionId}`);
    }
    const models = await readModels(this.ctx);
    const agentOptions: { provider?: string; model?: string } = {};
    if (params.model !== undefined) {
      const target = resolveModelRequest(models, params.model);
      const slash = target.id.indexOf('/');
      agentOptions.provider = target.id.slice(0, slash);
      agentOptions.model = target.id.slice(slash + 1);
    } else {
      // Prefer a selectable route: configured default, then the deployment default, then the first catalog entry.
      const fallbackSelection = this.defaultSelection();
      const candidates = [
        this.defaultModel,
        fallbackSelection === undefined ? undefined : `${fallbackSelection.provider}/${fallbackSelection.model}`,
        models[0]?.id,
      ];
      const preferred = candidates.find(
        (candidate) => candidate !== undefined && models.some((model) => model.id === candidate),
      );
      if (preferred !== undefined) {
        const slash = preferred.indexOf('/');
        agentOptions.provider = preferred.slice(0, slash);
        agentOptions.model = preferred.slice(slash + 1);
      } else if (fallbackSelection !== undefined) {
        agentOptions.provider = fallbackSelection.provider;
        agentOptions.model = fallbackSelection.model;
      }
    }
    if (agentOptions.provider === undefined || agentOptions.model === undefined) {
      throw invalidParams(
        'no model is available: pass model on session/open or configure the agent-default-model row',
      );
    }
    const bridge = await BridgeSession.create(
      {
        ctx: this.ctx,
        sessionId: params.sessionId,
        cwd: params.cwd,
        agentOptions,
        ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
        mcpServers: params.mcpServers ?? {},
      },
      this.sessionContext(),
    );
    const record: OpenSession = {
      bridge,
      cwd: params.cwd,
      ...(params.title === undefined ? {} : { title: params.title }),
    };
    this.sessions.set(params.sessionId, record);
    try {
      if (params.thinkingOption !== undefined) {
        const current = bridge.agent.model.current();
        if (current === undefined) throw invalidParams('thinkingOption requires a model selection');
        const entry = models.find((model) => model.id === `${current.provider}/${current.model}`);
        if (entry === undefined) {
          throw invalidParams(`unknown model: ${current.provider}/${current.model}`);
        }
        bridge.agent.model.select({
          provider: current.provider,
          model: current.model,
          reasoningEffort: resolveThinkingOption(entry, params.thinkingOption),
        });
      }
      if (params.mode !== undefined) {
        const presets = this.ctx.get('permissionPresets');
        if (presets === undefined) throw invalidParams('this composition mounts no permission presets');
        presets.set(bridge.session, params.mode);
      }
      bridge.setPreapproved(preapprovedToolNames(params.toolPolicy));
      const config = await bridge.config();
      this.notify({
        type: 'session.opened',
        sessionId: params.sessionId,
        capabilities: this.capabilities(),
        restoration: 'core',
        cwd: params.cwd,
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.persist ? { persistence: bridge.persistenceToken } : {}),
      });
      this.notify({ type: 'session.config', sessionId: params.sessionId, config });
      this.notify({ type: 'session.ready', sessionId: params.sessionId });
      return {
        config,
        ...(params.persist ? { persistence: bridge.persistenceToken } : {}),
        capabilities: this.capabilities(),
        commands: bridge.commands(),
      };
    } catch (error) {
      this.sessions.delete(params.sessionId);
      await bridge.close('session open failed');
      throw error;
    }
  }

  private async resume(params: ReturnType<typeof parseSessionResume>): Promise<SessionResumeResult> {
    this.assertCwd(params.cwd);
    if (this.sessions.has(params.sessionId)) {
      throw invalidParams(`session is already open: ${params.sessionId}`);
    }
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) throw invalidParams('this composition mounts no session persistence');
    const stored = await persistence.stat(params.sessionId as SessionId);
    if (stored === undefined) throw invalidParams(`session is not resumable: ${params.sessionId}`);
    if (stored.header.origin === 'subagent') throw invalidParams(`session is not resumable: ${params.sessionId}`);
    if (stored.header.cwd !== undefined && resolvePath(stored.header.cwd) !== resolvePath(params.cwd)) {
      throw invalidParams(`session cwd does not match: ${params.cwd}`);
    }
    const models = await readModels(this.ctx);
    const agentOptions: { provider?: string; model?: string } = {};
    if (params.model !== undefined) {
      const target = resolveModelRequest(models, params.model);
      const slash = target.id.indexOf('/');
      agentOptions.provider = target.id.slice(0, slash);
      agentOptions.model = target.id.slice(slash + 1);
    }
    // A reload carries the full per-session context: system prompt, MCP servers,
    // tool policy, and title must survive exactly as `session/open` composed them.
    const bridge = await BridgeSession.resume(
      {
        ctx: this.ctx,
        sessionId: params.sessionId,
        cwd: params.cwd,
        ...(agentOptions.provider === undefined ? {} : { agentOptions }),
        ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
        mcpServers: params.mcpServers,
      },
      this.sessionContext(),
    );
    const record: OpenSession = {
      bridge,
      cwd: params.cwd,
      ...(params.title === undefined ? {} : { title: params.title }),
    };
    this.sessions.set(params.sessionId, record);
    try {
      if (params.thinkingOption !== undefined) {
        const current = bridge.agent.model.current();
        if (current === undefined) throw invalidParams('thinkingOption requires a model selection');
        const entry = models.find((model) => model.id === `${current.provider}/${current.model}`);
        if (entry === undefined) throw invalidParams(`unknown model: ${current.provider}/${current.model}`);
        bridge.agent.model.select({
          provider: current.provider,
          model: current.model,
          reasoningEffort: resolveThinkingOption(entry, params.thinkingOption),
        });
      }
      if (params.mode !== undefined) {
        const presets = this.ctx.get('permissionPresets');
        if (presets === undefined) throw invalidParams('this composition mounts no permission presets');
        presets.set(bridge.session, params.mode);
      }
      bridge.setPreapproved(preapprovedToolNames(params.toolPolicy));
      const config = await bridge.config();
      this.notify({
        type: 'session.opened',
        sessionId: params.sessionId,
        capabilities: this.capabilities(),
        restoration: 'core',
        cwd: params.cwd,
        ...(params.title === undefined ? {} : { title: params.title }),
        persistence: params.persistence,
      });
      bridge.replayHistory();
      this.notify({ type: 'session.config', sessionId: params.sessionId, config });
      this.notify({ type: 'session.ready', sessionId: params.sessionId });
      return { config, capabilities: this.capabilities(), commands: bridge.commands() };
    } catch (error) {
      this.sessions.delete(params.sessionId);
      await bridge.close('session resume failed');
      throw error;
    }
  }

  private async prompt(params: ReturnType<typeof parseSessionPrompt>): Promise<{ turnId?: string }> {
    const record = this.requireSession(params.sessionId);
    return record.bridge.prompt(params.prompt);
  }

  private cancel(sessionId: string): Record<string, never> {
    const record = this.requireSession(sessionId);
    record.bridge.cancel();
    return {};
  }

  private async configure(params: ReturnType<typeof parseSessionConfigure>): Promise<{ config: BridgeConfigState }> {
    const record = this.requireSession(params.sessionId);
    return { config: await record.bridge.configure(params.changes) };
  }

  private async close(sessionId: string): Promise<Record<string, never>> {
    const record = this.requireSession(sessionId);
    try {
      await record.bridge.close('the client closed the session');
    } finally {
      if (this.sessions.get(sessionId) === record) this.sessions.delete(sessionId);
    }
    return {};
  }

  private async list(params: ReturnType<typeof parseSessionList>): Promise<SessionListResult> {
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) return { sessions: [] };
    const listed = await persistence.list();
    const wantedCwd = params.cwd === undefined ? undefined : resolvePath(params.cwd);
    const entries = listed
      .filter((snapshot) => snapshot.header.origin !== 'subagent')
      .filter((snapshot) => snapshot.header.cwd !== undefined && isAbsolute(snapshot.header.cwd))
      .filter((snapshot) => wantedCwd === undefined || resolvePath(snapshot.header.cwd!) === wantedCwd)
      .sort((left, right) => right.header.createdAt - left.header.createdAt)
      .slice(0, params.limit ?? 50);
    return {
      sessions: entries.map((snapshot) => ({
        persistence: { version: 1, data: { sessionId: String(snapshot.header.id) } },
        cwd: snapshot.header.cwd!,
        updatedAt: new Date(snapshot.header.createdAt).toISOString(),
      })),
    };
  }

  private respondPermission(requestId: string, response: unknown): Record<string, never> {
    const decision = permissionDecisionOf(response);
    for (const record of this.sessions.values()) {
      if (record.bridge.respondPermission(requestId, decision)) return {};
    }
    // A late or duplicate card must not fail the turn; the operation is already gone.
    process.stderr.write(`paseo-bridge: stale permission response: ${requestId}
`);
    return {};
  }

  private respondQuestion(requestId: string, result: unknown): Record<string, never> {
    for (const record of this.sessions.values()) {
      if (record.bridge.respondQuestion(requestId, result)) return {};
    }
    // A late or duplicate question response has no live waiter. Returning success lets the
    // client clear its stale card without turning the agent into an error state.
    process.stderr.write(`paseo-bridge: stale question response: ${requestId}
`);
    return {};
  }

  private sessionContext(): {
    notify: (event: BridgeEvent) => void;
    capabilities: () => string[];
  } {
    return {
      notify: (event) => this.notify(event),
      capabilities: () => this.capabilities(),
    };
  }

  private notify(event: BridgeEvent): void {
    this.transport.notify(EVENT_METHOD, { sessionId: event.sessionId, event });
  }

  /** The deployment's default model selection, when the composition provides one. */
  private defaultSelection(): { provider: string; model: string } | undefined {
    const defaults = this.ctx.get('agentDefaultModel');
    if (defaults === undefined) return undefined;
    try {
      const selection = defaults.currentSelection();
      return { provider: selection.provider, model: selection.model };
    } catch {
      return undefined;
    }
  }

  private requireSession(sessionId: string): OpenSession {
    const record = this.sessions.get(sessionId);
    if (record === undefined) throw invalidParams(`unknown session: ${sessionId}`);
    return record;
  }

  private assertCwd(cwd: string): void {
    if (!isAbsolute(cwd)) throw invalidParams(`cwd must be an absolute path: ${cwd}`);
  }
}
