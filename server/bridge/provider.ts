import {
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  ProviderInputSchema,
  negotiateProviderCapabilities,
  requireProviderCapabilities,
} from "@getpaseo/plugin/server/provider";
import type {
  ProviderCatalog,
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderMcpServerConfig,
  ProviderPersistence,
  ProviderPermissionResponse,
  ProviderRegistration,
  ProviderSessionConfig,
  ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import { homedir } from "node:os";
import { join } from "node:path";
import { DSH_BRIDGE_COMMAND, DSH_MIN_VERSION } from "../../shared/dsh-runtime.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { dshInstallation } from "../installation.js";
import { probeDshRuntime } from "../dsh-runtime.js";
import { prepareIsolatedDshHome } from "./home.js";
import { BridgeClient, type BridgeExitInfo } from "./client.js";
import {
  toBridgePromptContent,
  toPermissionRequest,
  toProviderCatalog,
  toProviderCommands,
  toProviderConfig,
  toProviderMetrics,
  toProviderTimelineItem,
  toQuestionRequest,
} from "./mapper.js";
import {
  isRecord,
  type BridgeCapability,
  type BridgeCatalog,
  type BridgeConfigChanges,
  type BridgeConfigState,
  type BridgeEvent,
  type BridgeEventEnvelope,
  type BridgeMcpServer,
  type BridgePersistence,
  type BridgePrompt,
  type BridgeSessionContext,
  type BridgeSessionOpenResult,
  type BridgeSessionSummary,
} from "./protocol.js";

const DSH_DOCS_URL = "https://github.com/deepseek-ai/deepseek-harness";

/**
 * Protocol v1 guarantees these capabilities. Optional ones are advertised only
 * when the bridge lists them after `initialize` or `session/open`.
 */
const BRIDGE_CORE_CAPABILITIES: readonly string[] = [
  "prompt.message",
  "session.can_stop_runtime",
  "session.configure",
  "timeline.plugin",
  "session.metrics",
];

/**
 * Bridge v1 capabilities use feature names rather than Paseo capability ids.
 * Both vocabularies are accepted so a future bridge can report Paseo ids.
 */
const BRIDGE_CAPABILITY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "image-input": ["prompt.image"],
  commands: ["prompt.command"],
  "session/list": ["session.list"],
  "session/configure": ["session.configure"],
  "session/prompt": ["prompt.message"],
  persistence: ["session.persistence"],
  permission: ["permission", "permission.tool_policy"],
  question: ["permission"],
  "permission.tool_policy": ["permission", "permission.tool_policy"],
  "prompt.steer": ["prompt.steer"],
  "prompt.image": ["prompt.image"],
  "prompt.command": ["prompt.command"],
  "prompt.output_schema": ["prompt.output_schema"],
  "session.persistence": ["session.persistence"],
  "session.metrics": ["session.metrics"],
  "timeline.plugin": ["timeline.plugin"],
  "session.list": ["session.list"],
};

/** Paseo capabilities this provider can forward when the bridge supports them. */
const PROVIDER_SUPPORTED_CAPABILITIES: readonly string[] = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.output_schema",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.configure",
  "session.list",
  "session.metrics",
  "session.persistence",
  "permission",
  "permission.tool_policy",
  "timeline.plugin",
];

const DEFAULT_OPEN_TIMEOUT_MS = 60_000;
const DEFAULT_CATALOG_TIMEOUT_MS = 60_000;
const DEFAULT_CATALOG_RETRY_MS = 10_000;
const DEFAULT_CATALOG_RETRY_INTERVAL_MS = 250;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

export interface BridgeProviderOptions {
  /** Defaults to `dsh --profile paseo-bridge`. */
  command?: readonly [string, ...string[]];
  /** Per-request JSON-RPC timeout; long-running prompts resolve immediately by contract. */
  requestTimeoutMs?: number;
  /** `initialize` plus `session/open` or `session/resume`. */
  openTimeoutMs?: number;
  catalogTimeoutMs?: number;
  /** Retry an empty catalog while a fresh profile imports settings. Defaults to 10s. */
  catalogRetryMs?: number;
  catalogRetryIntervalMs?: number;
  /** Probe `dsh --version` before connecting. Defaults to true. */
  checkRuntime?: boolean;
  /** Bridge-only DSH home. `null`/unset keeps the launch environment's home. */
  dshHome?: string | null;
  closeTimeoutMs?: number;
  /** Receives stderr and framing diagnostics. Never written to stdout. */
  onDiagnostic?: (line: string) => void;
}

type PendingAnswer =
  | { kind: "permission" }
  | { kind: "question"; questions: unknown[] };

interface SessionRuntime {
  id: string;
  /** Session id used on the bridge wire. On resume it can differ from the Paseo boundary id. */
  wireId: string;
  client: BridgeClient;
  capabilities: string[];
  config?: ReturnType<typeof toProviderConfig>;
  /** Prompts whose `session.prompt_result` has not been published yet. */
  pendingPrompts: Map<string, { clientMessageId: string }>;
  /** clientMessageIds that already have a prompt result. */
  promptResults: Set<string>;
  /** Turns that started but have no terminal event yet. */
  activeTurns: Set<string>;
  pendingAnswers: Map<string, PendingAnswer>;
  /** Inputs recorded when a bridge tool call starts; completed updates carry only output. */
  toolCalls: Map<string, { name: string; input: JsonValue }>;
  queuedEvents: BridgeEventEnvelope[];
  opened: boolean;
  ready: boolean;
  closed: boolean;
  runtimeFailed: boolean;
  suppressConfigEvents: boolean;
}

interface ConnectionState {
  readonly options: BridgeProviderOptions;
  readonly launch?: ProviderConnectRequest["launch"];
  readonly capabilities: readonly string[];
  readonly sessions: Map<string, SessionRuntime>;
  readonly listeners: Set<(event: ProviderEvent) => void>;
  readonly inFlight: Set<Promise<void>>;
  emit(event: ProviderEvent): void;
  closed: boolean;
}

export function createBridgeDshProvider(options: BridgeProviderOptions = {}): ProviderRegistration {
  const command = options.command ?? DSH_BRIDGE_COMMAND;
  return {
    id: "deepseek-harness-native",
    label: "DeepSeek Harness",
    description: "DeepSeek Harness through its native Paseo bridge protocol",
    icon: "icon.svg",
    command,
    docsUrl: DSH_DOCS_URL,
    installation: dshInstallation,
    async connect(request) {
      return createBridgeConnection(request, options);
    },
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "No dsh command is configured" };
      }
      return {
        available: true,
        diagnostic: [
          `Command: ${launch.command}`,
          "Profile: paseo-bridge",
          `DSH_HOME: ${launch.env.DSH_HOME ?? "(default)"}`,
        ].join("\n"),
      };
    },
  };
}

export async function createBridgeConnection(
  request: ProviderConnectRequest,
  options: BridgeProviderOptions = {},
): Promise<ProviderConnection> {
  if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) {
    throw new Error(`DSH bridge provider requires provider protocol ${PROVIDER_PROTOCOL_VERSION}`);
  }
  if (options.checkRuntime !== false) {
    const runtime = await probeDshRuntime({
      command: request.launch?.command ?? DSH_BRIDGE_COMMAND[0],
      ...(request.launch?.env === undefined ? {} : { env: request.launch.env }),
    });
    if (!runtime.supported) {
      const found = runtime.version ?? "unknown";
      throw new Error(
        `DeepSeek Harness runtime is not supported: found ${found}, requires ${DSH_MIN_VERSION}.` +
          (runtime.error === null ? "" : ` ${runtime.error}`),
      );
    }
  }
  const capabilities = negotiateProviderCapabilities(
    request.capabilities,
    PROVIDER_SUPPORTED_CAPABILITIES,
  );

  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, SessionRuntime>();
  const inFlight = new Set<Promise<void>>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const state: ConnectionState = {
    options,
    launch: request.launch,
    capabilities,
    sessions,
    listeners,
    inFlight,
    closed: false,
    emit(event) {
      if (closed) return;
      const parsed = ProviderEventSchema.parse(event);
      for (const listener of listeners) listener(parsed);
    },
  };

  return {
    version: PROVIDER_PROTOCOL_VERSION,
    capabilities,
    async send(input) {
      if (closed) throw new Error("DSH bridge provider connection is closed");
      const parsed = ProviderInputSchema.parse(input);
      validateAdmission(parsed, state);
      const operation = Promise.resolve()
        .then(() => dispatch(parsed, state))
        .catch((error: unknown) => emitOperationFailure(parsed, state, error));
      inFlight.add(operation);
      void operation.finally(() => inFlight.delete(operation));
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closePromise) return closePromise;
      closed = true;
      state.closed = true;
      closePromise = (async () => {
        await Promise.all(inFlight);
        const active = [...sessions.values()];
        sessions.clear();
        for (const session of active) session.closed = true;
        await Promise.all(active.map((session) => session.client.close().catch(() => undefined)));
        listeners.clear();
      })();
      return closePromise;
    },
  };
}

function validateAdmission(input: ProviderInput, state: ConnectionState): void {
  if (input.type === "session.open") {
    if (state.sessions.has(input.sessionId)) {
      throw new Error(`Session already exists: ${input.sessionId}`);
    }
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  if (!("sessionId" in input)) {
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  const session = requireSession(state, input.sessionId);
  requireProviderCapabilities(session.capabilities, input);
}

function requireSession(state: ConnectionState, sessionId: string): SessionRuntime {
  const session = state.sessions.get(sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  return session;
}

function emitOperationFailure(
  input: ProviderInput,
  state: ConnectionState,
  error: unknown,
): void {
  const failure = { message: describeError(error) };
  if (input.type === "session.prompt") {
    const session = state.sessions.get(input.sessionId);
    if (session?.promptResults.has(input.prompt.clientMessageId)) return;
    session?.promptResults.add(input.prompt.clientMessageId);
    session?.pendingPrompts.delete(input.prompt.clientMessageId);
    state.emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "failed", error: failure },
    });
    return;
  }
  if ("requestId" in input) {
    state.emit({ type: "request.failed", requestId: input.requestId, error: failure });
    return;
  }
  if ("sessionId" in input) {
    state.emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: failure });
  }
}

async function dispatch(input: ProviderInput, state: ConnectionState): Promise<void> {
  switch (input.type) {
    case "catalog":
      return discover(input, state);
    case "sessions":
      return listSessions(input, state);
    case "session.open":
      return openSession(input, state);
    case "session.prompt":
      return promptSession(input, state);
    case "session.interrupt": {
      const session = requireSession(state, input.sessionId);
      await session.client.request(
        "session/cancel",
        { sessionId: session.wireId },
        requestTimeout(state),
      );
      state.emit({ type: "request.completed", requestId: input.requestId });
      return;
    }
    case "session.permission":
      return respondToPermission(input, state);
    case "session.configure":
      return configureSession(input, state);
    case "session.close":
      return closeSession(input, state);
    case "session.can_stop_runtime": {
      const session = requireSession(state, input.sessionId);
      state.emit({
        type: "session.can_stop_runtime",
        requestId: input.requestId,
        sessionId: input.sessionId,
        canStop: session.client.alive && !session.closed,
      });
      return;
    }
    case "session.revert":
    case "session.archive":
    case "session.unarchive":
      throw new Error(`${input.type} is not supported by the DSH bridge protocol v1`);
  }
}

function requestTimeout(state: ConnectionState): number {
  return state.options.requestTimeoutMs ?? 30_000;
}

function openTimeout(state: ConnectionState): number {
  return state.options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
}

function catalogTimeout(state: ConnectionState): number {
  return state.options.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
}

function closeTimeout(state: ConnectionState): number {
  return state.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
}

interface StartBridgeOptions {
  cwd: string;
  env?: Readonly<Record<string, string>>;
}

/**
 * Starts and initializes one bridge child. Every session owns its own child;
 * catalog and session listing use short-lived children.
 */
async function startBridge(
  state: ConnectionState,
  start: StartBridgeOptions,
  hooks: {
    onEvent?: (envelope: BridgeEventEnvelope) => void;
    onExit?: (info: BridgeExitInfo) => void;
  } = {},
): Promise<BridgeClient> {
  const launch = state.launch;
  const command = launch?.command ?? DSH_BRIDGE_COMMAND[0];
  const args = launch ? launch.args : [...DSH_BRIDGE_COMMAND.slice(1)];
  const env: NodeJS.ProcessEnv = {
    ...(launch?.env ?? process.env),
    ...(start.env ?? {}),
  };
  if (state.options.dshHome) {
    const sourceHome = env.DSH_HOME ?? join(homedir(), ".dsh");
    env.DSH_HOME = prepareIsolatedDshHome(sourceHome, state.options.dshHome);
  }
  return BridgeClient.start({
    command,
    args,
    cwd: start.cwd,
    env,
    requestTimeoutMs: requestTimeout(state),
    startupTimeoutMs: openTimeout(state),
    shutdownTimeoutMs: Math.min(closeTimeout(state), DEFAULT_CLOSE_TIMEOUT_MS),
    initializeParams: { cwd: start.cwd },
    onDiagnostic: state.options.onDiagnostic,
    onEvent: hooks.onEvent,
    onExit: hooks.onExit,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function discover(
  input: Extract<ProviderInput, { type: "catalog" }>,
  state: ConnectionState,
): Promise<void> {
  const cwd = input.cwd ?? process.cwd();
  const client = await startBridge(state, { cwd });
  try {
    const retryMs = state.options.catalogRetryMs ?? DEFAULT_CATALOG_RETRY_MS;
    const retryIntervalMs =
      state.options.catalogRetryIntervalMs ?? DEFAULT_CATALOG_RETRY_INTERVAL_MS;
    const deadline = Date.now() + retryMs;
    let catalog: BridgeCatalog;
    while (true) {
      catalog = await client.request<BridgeCatalog>(
        "catalog",
        { cwd },
        catalogTimeout(state),
      );
      if (catalog.models.length > 0 || Date.now() >= deadline) break;
      await sleep(retryIntervalMs);
    }
    state.emit({ type: "catalog", requestId: input.requestId, catalog: toProviderCatalog(catalog) });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function listSessions(
  input: Extract<ProviderInput, { type: "sessions" }>,
  state: ConnectionState,
): Promise<void> {
  const cwd = input.cwd ?? process.cwd();
  const client = await startBridge(state, { cwd });
  try {
    if (!bridgeHasCapability(client.initialize.capabilities, ["session/list", "session.list"])) {
      // Protocol v1 makes session listing optional. Report the limitation honestly.
      state.emit({ type: "sessions", requestId: input.requestId, sessions: [] });
      return;
    }
    const result = await client.request<{ sessions: BridgeSessionSummary[] }>(
      "session/list",
      {
        cwd: input.cwd,
        ...(input.query ? { query: input.query } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      },
      requestTimeout(state),
    );
    const sessions: ProviderSessionSummary[] = [];
    for (const summary of result.sessions ?? []) {
      const persistence = toProviderPersistence(summary.persistence);
      if (!persistence || typeof summary.cwd !== "string") continue;
      sessions.push({
        persistence,
        cwd: summary.cwd,
        ...(summary.title ? { title: summary.title } : {}),
        ...(summary.description ? { description: summary.description } : {}),
        ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
      });
    }
    state.emit({ type: "sessions", requestId: input.requestId, sessions });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  state: ConnectionState,
): Promise<void> {
  const config = input.config;
  const cwd = config.cwd || process.cwd();
  const wireSessionId = input.persistence
    ? (bridgeSessionIdOf(input.persistence) ?? input.sessionId)
    : input.sessionId;
  const earlyEvents: BridgeEventEnvelope[] = [];
  // Assigned after startBridge resolves; events emitted during initialize are queued above.
  let session: SessionRuntime | undefined;
  const client = await startBridge(
    state,
    { cwd, env: config.env },
    {
      onEvent(envelope) {
        if (session) handleBridgeEvent(state, session, envelope);
        else earlyEvents.push(envelope);
      },
      onExit(info) {
        if (session) handleChildExit(state, session, info);
      },
    },
  );

  session = {
    id: input.sessionId,
    wireId: wireSessionId,
    client,
    capabilities: [...state.capabilities],
    pendingPrompts: new Map(),
    promptResults: new Set(),
    activeTurns: new Set(),
    pendingAnswers: new Map(),
    toolCalls: new Map(),
    queuedEvents: earlyEvents,
    opened: false,
    ready: false,
    closed: false,
    runtimeFailed: false,
    suppressConfigEvents: false,
  };
  const current = session;

  try {
    const response = input.persistence
      ? await client.request<BridgeSessionOpenResult>(
          "session/resume",
          {
            sessionId: wireSessionId,
            persistence: toBridgePersistence(input.persistence, wireSessionId),
            cwd,
            ...bridgeSessionContext(config),
          },
          openTimeout(state),
        )
      : await client.request<BridgeSessionOpenResult>(
          "session/open",
          {
            sessionId: input.sessionId,
            cwd,
            ...bridgeSessionContext(config),
            persist: config.persist,
          },
          openTimeout(state),
        );

    if (state.closed) {
      await client.close().catch(() => undefined);
      return;
    }

    current.capabilities = sessionCapabilities(state.capabilities, response.capabilities);
    current.config = toProviderConfig(response.config);
    current.opened = true;
    state.sessions.set(input.sessionId, current);

    const persistence = choosePersistence(
      input,
      response,
      config,
      current.capabilities.includes("session.persistence"),
    );
    state.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: current.capabilities,
      restoration: "core",
      ...(persistence ? { persistence } : {}),
      ...(config.title ? { title: config.title } : {}),
      cwd,
    });
    state.emit({
      type: "session.commands",
      sessionId: input.sessionId,
      commands: toProviderCommands(response.commands),
    });
    state.emit({ type: "session.config", sessionId: input.sessionId, config: current.config });
    state.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    current.ready = true;
    flushQueuedEvents(state, current);
  } catch (error) {
    current.closed = true;
    state.sessions.delete(input.sessionId);
    await client.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Rebuilds the per-session context that must survive a reload. Only fields the
 * session config actually defines are sent; the bridge ignores unknown extras.
 */
function bridgeSessionContext(config: ProviderSessionConfig): BridgeSessionContext {
  return {
    ...(config.model ? { model: config.model } : {}),
    ...(config.mode ? { mode: config.mode } : {}),
    ...(config.thinkingOption ? { thinkingOption: config.thinkingOption } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    ...providerOptions(config),
    mcpServers: toBridgeMcpServers(config.mcpServers),
    ...(config.toolPolicy ? { toolPolicy: config.toolPolicy } : {}),
    ...(config.title ? { title: config.title } : {}),
  };
}

function providerOptions(config: ProviderSessionConfig): { providerOptions?: Record<string, unknown> } {
  const value = config.providerOptions ?? config.settings;
  if (!value || Object.keys(value).length === 0) return {};
  return { providerOptions: { ...value } };
}

function toBridgeMcpServers(
  servers: Readonly<Record<string, ProviderMcpServerConfig>>,
): Record<string, BridgeMcpServer> {
  const mapped: Record<string, BridgeMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.type === "stdio") {
      mapped[name] = {
        type: "stdio",
        command: server.command,
        ...(server.args ? { args: [...server.args] } : {}),
        ...(server.env ? { env: { ...server.env } } : {}),
      };
      continue;
    }
    // The bridge protocol carries remote MCP servers as HTTP; SSE is passed as HTTP.
    mapped[name] = {
      type: "http",
      url: server.url,
      ...(server.headers ? { headers: { ...server.headers } } : {}),
    };
  }
  return mapped;
}

function sessionCapabilities(
  connectionCapabilities: readonly string[],
  bridgeCapabilities: BridgeCapability[] | undefined,
): string[] {
  const supported = new Set(BRIDGE_CORE_CAPABILITIES);
  for (const capability of bridgeCapabilities ?? []) {
    if (connectionCapabilities.includes(capability)) supported.add(capability);
    for (const alias of BRIDGE_CAPABILITY_ALIASES[capability] ?? []) supported.add(alias);
  }
  return connectionCapabilities.filter((capability) => supported.has(capability));
}

function bridgeHasCapability(
  capabilities: readonly string[],
  candidates: readonly string[],
): boolean {
  return candidates.some((candidate) => capabilities.includes(candidate));
}

function bridgeSessionIdOf(persistence: ProviderPersistence): string | undefined {
  if (!isRecord(persistence.data)) return undefined;
  const sessionId = persistence.data.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
}

function toProviderPersistence(value: unknown): ProviderPersistence | undefined {
  if (!isRecord(value) || typeof value.version !== "number" || !("data" in value)) return undefined;
  if (!isRecord(value.data) || typeof value.data.sessionId !== "string") return undefined;
  return { version: value.version, data: value.data as ProviderPersistence["data"] };
}

function toBridgePersistence(
  persistence: ProviderPersistence,
  fallbackSessionId: string,
): BridgePersistence {
  if (
    persistence.version === 1 &&
    isRecord(persistence.data) &&
    typeof persistence.data.sessionId === "string"
  ) {
    return { version: 1, data: { sessionId: persistence.data.sessionId } };
  }
  return { version: 1, data: { sessionId: fallbackSessionId } };
}

function choosePersistence(
  input: Extract<ProviderInput, { type: "session.open" }>,
  response: BridgeSessionOpenResult,
  config: ProviderSessionConfig,
  bridgeSupportsPersistence: boolean,
): ProviderPersistence | undefined {
  const fromResponse = toProviderPersistence(response.persistence);
  if (fromResponse) return fromResponse;
  if (input.persistence) return input.persistence;
  // Do not hand Paseo a token the bridge cannot resume from.
  if (!config.persist || !bridgeSupportsPersistence) return undefined;
  return { version: 1, data: { sessionId: input.sessionId } };
}

async function promptSession(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  state: ConnectionState,
): Promise<void> {
  const session = requireSession(state, input.sessionId);
  const prompt = input.prompt;
  const wirePrompt: BridgePrompt = {
    clientMessageId: prompt.clientMessageId,
    delivery: prompt.delivery,
    input:
      prompt.input.type === "command"
        ? { type: "command", name: prompt.input.name, arguments: prompt.input.arguments }
        : { type: "message", content: toBridgePromptContent(prompt.input.content) },
    ...(prompt.outputSchema !== undefined ? { outputSchema: prompt.outputSchema } : {}),
  };
  session.pendingPrompts.set(prompt.clientMessageId, {
    clientMessageId: prompt.clientMessageId,
  });
  try {
    await session.client.request(
      "session/prompt",
      { sessionId: session.wireId, prompt: wirePrompt },
      requestTimeout(state),
    );
  } catch (error) {
    session.pendingPrompts.delete(prompt.clientMessageId);
    throw error;
  }
}

async function configureSession(
  input: Extract<ProviderInput, { type: "session.configure" }>,
  state: ConnectionState,
): Promise<void> {
  const session = requireSession(state, input.sessionId);
  const fallbackModel =
    input.changes.model === null
      ? session.config?.models.find((model) => model.isDefault)?.id
      : input.changes.model;
  // A session config does not carry the catalog's default mode. Keep the current
  // mode when Paseo asks to clear it; the bridge rejects an explicit null.
  const fallbackMode = input.changes.mode === null ? undefined : input.changes.mode;
  const changes: BridgeConfigChanges = {
    ...(fallbackModel !== undefined && fallbackModel !== null ? { model: fallbackModel } : {}),
    ...(fallbackMode !== undefined && fallbackMode !== null ? { mode: fallbackMode } : {}),
    ...(input.changes.thinkingOption !== undefined
      ? { thinkingOption: input.changes.thinkingOption }
      : {}),
    ...(input.changes.providerOptions !== undefined
      ? { providerOptions: { ...input.changes.providerOptions } }
      : {}),
  };
  session.suppressConfigEvents = true;
  try {
    const response = await session.client.request<{ config: BridgeConfigState }>(
      "session/configure",
      { sessionId: session.wireId, changes },
      requestTimeout(state),
    );
    session.config = toProviderConfig(response.config);
  } finally {
    session.suppressConfigEvents = false;
  }
  state.emit({ type: "session.config", sessionId: input.sessionId, config: session.config! });
  state.emit({ type: "request.completed", requestId: input.requestId });
}

async function respondToPermission(
  input: Extract<ProviderInput, { type: "session.permission" }>,
  state: ConnectionState,
): Promise<void> {
  const session = requireSession(state, input.sessionId);
  const pending = session.pendingAnswers.get(input.permissionId) ?? { kind: "permission" };
  session.pendingAnswers.delete(input.permissionId);
  const params =
    pending.kind === "question"
      ? {
          requestId: input.permissionId,
          result: toBridgeQuestionResult(input.response, pending.questions),
        }
      : { requestId: input.permissionId, response: toBridgePermissionDecision(input.response) };
  await session.client.request(
    pending.kind === "question" ? "question/respond" : "permission/respond",
    params,
    requestTimeout(state),
  );
  state.emit({
    type: "session.permission_resolved",
    sessionId: input.sessionId,
    permissionId: input.permissionId,
  });
}

/** Bridge v1 expects a string decision or `{ action }`; Paseo sends a behavior. */
function toBridgePermissionDecision(
  response: ProviderPermissionResponse,
): "allow" | "reject" {
  return response.behavior === "allow" ? "allow" : "reject";
}

/**
 * Paseo's question card submits `{ ...toolInput, answers: { header: text } }`.
 * DSH expects one `{ id, selected, custom? }` item per question id. Map by
 * id/header/question text, split multi-select labels, and keep free text as
 * `custom` instead of inventing an option.
 */
function toBridgeQuestionResult(
  response: ProviderPermissionResponse,
  questions: unknown[],
): { answers: unknown[] } | { cancelled: true } {
  if (response.behavior !== "allow") return { cancelled: true };
  const updated = response.updatedInput;
  if (!updated) return { answers: [] };
  const rawAnswers = updated.answers;
  if (Array.isArray(rawAnswers)) return { answers: rawAnswers };
  const answerMap = isRecord(rawAnswers) ? rawAnswers : updated;
  return {
    answers: questions.map((question) => answerForQuestion(question, answerMap)),
  };
}

function answerForQuestion(
  question: unknown,
  answers: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const record = isRecord(question) ? question : {};
  const id =
    readString(record.id) ?? readString(record.header) ?? readString(record.question) ?? "question";
  const value = readAnswer(answers, record);
  const labels = optionLabels(record.options);
  const normalized = normalizeAnswer(value, labels, record.multiSelect === true);
  return {
    id,
    selected: normalized.selected,
    ...(normalized.custom ? { custom: normalized.custom } : {}),
  };
}

function readAnswer(
  answers: Readonly<Record<string, unknown>>,
  question: Readonly<Record<string, unknown>>,
): unknown {
  for (const key of [question.id, question.header, question.question, "undefined"]) {
    if (typeof key === "string" && key in answers) return answers[key];
  }
  return undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function optionLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option) => {
    if (typeof option === "string") return [option];
    return isRecord(option) && typeof option.label === "string" ? [option.label] : [];
  });
}

function normalizeAnswer(
  value: unknown,
  labels: readonly string[],
  multiSelect: boolean,
): { selected: string[]; custom?: string } {
  if (Array.isArray(value)) {
    return { selected: value.filter((entry): entry is string => typeof entry === "string") };
  }
  if (typeof value !== "string") {
    return value === undefined || value === null
      ? { selected: [] }
      : { selected: [], custom: String(value) };
  }
  const text = value.trim();
  if (text.length === 0) return { selected: [] };
  if (multiSelect) {
    const split = splitSelectedLabels(text, labels);
    return { selected: split.selected, ...(split.custom ? { custom: split.custom } : {}) };
  }
  if (labels.includes(text)) return { selected: [text] };
  return { selected: [], custom: text };
}

function splitSelectedLabels(
  text: string,
  labels: readonly string[],
): { selected: string[]; custom?: string } {
  let remaining = text;
  const selected: string[] = [];
  while (remaining.length > 0) {
    const label = [...labels]
      .filter((candidate) => !selected.includes(candidate))
      .sort((left, right) => right.length - left.length)
      .find(
        (candidate) =>
          remaining === candidate || remaining.startsWith(`${candidate}, `),
      );
    if (label === undefined) break;
    selected.push(label);
    remaining = remaining === label ? "" : remaining.slice(label.length + 2);
  }
  return { selected, ...(remaining.length > 0 ? { custom: remaining } : {}) };
}

async function closeSession(
  input: Extract<ProviderInput, { type: "session.close" }>,
  state: ConnectionState,
): Promise<void> {
  const session = requireSession(state, input.sessionId);
  state.sessions.delete(input.sessionId);
  try {
    await session.client
      .request("session/close", { sessionId: session.wireId }, closeTimeout(state))
      .catch(() => undefined);
  } finally {
    await session.client.close().catch(() => undefined);
    if (!session.closed) {
      session.closed = true;
      state.emit({ type: "session.closed", sessionId: input.sessionId });
    }
    state.emit({ type: "request.completed", requestId: input.requestId });
  }
}

function flushQueuedEvents(state: ConnectionState, session: SessionRuntime): void {
  const queued = session.queuedEvents;
  session.queuedEvents = [];
  for (const envelope of queued) {
    // Snapshot events duplicate the authoritative open response.
    if (
      envelope.event.type === "session.opened" ||
      envelope.event.type === "session.ready" ||
      envelope.event.type === "session.config"
    ) {
      continue;
    }
    handleBridgeEvent(state, session, envelope);
  }
}

function handleBridgeEvent(
  state: ConnectionState,
  session: SessionRuntime,
  envelope: BridgeEventEnvelope,
): void {
  const event = envelope.event;
  if (session.closed) return;
  if (envelope.sessionId !== session.wireId) {
    state.options.onDiagnostic?.(
      `event for ${envelope.sessionId} arrived on session ${session.id}: ${event.type}`,
    );
    return;
  }
  switch (event.type) {
    case "session.opened":
    case "session.ready":
      // The response to session/open or session/resume drives Paseo's open lifecycle.
      return;
    case "session.config":
      if (session.suppressConfigEvents || !session.ready) return;
      if (session.config) {
        session.config = toProviderConfig(event.config);
        state.emit({ type: "session.config", sessionId: session.id, config: session.config });
      }
      return;
    case "session.closed":
      retireSession(state, session);
      return;
    case "session.runtime_failed":
      if (session.runtimeFailed) return;
      session.runtimeFailed = true;
      state.emit({
        type: "session.runtime_failed",
        sessionId: session.id,
        error: {
          message: event.error.message,
          ...(event.error.diagnostic ? { diagnostic: event.error.diagnostic } : {}),
        },
      });
      return;
    case "session.prompt_result": {
      const alreadyPublished = session.promptResults.has(event.clientMessageId);
      session.pendingPrompts.delete(event.clientMessageId);
      // A turn-start event publishes the admission result early. The bridge's
      // end-of-turn result is then redundant; a failure is visible on the turn.
      if (alreadyPublished) return;
      session.promptResults.add(event.clientMessageId);
      state.emit({
        type: "session.prompt_result",
        sessionId: session.id,
        clientMessageId: event.clientMessageId,
        result:
          event.result.type === "turn"
            ? { type: "turn", turnId: event.result.turnId }
            : event.result.type === "completed"
              ? { type: "completed" }
              : { type: "failed", error: { message: event.result.error.message } },
      });
      return;
    }
    case "session.turn": {
      if (event.state === "started") {
        session.activeTurns.add(event.turnId);
        publishPromptForTurn(state, session, event.turnId);
      } else {
        session.activeTurns.delete(event.turnId);
      }
      state.emit({
        type: "session.turn",
        sessionId: session.id,
        turnId: event.turnId,
        state: event.state,
        ...(event.metrics ? { metrics: toProviderMetrics(event.metrics) } : {}),
      });
      return;
    }
    case "session.metrics":
      if (!session.capabilities.includes("session.metrics")) return;
      state.emit({
        type: "session.metrics",
        sessionId: session.id,
        metrics: toProviderMetrics(event.metrics),
      });
      return;
    case "timeline.item": {
      if (event.item.type === "plugin" && !session.capabilities.includes("timeline.plugin")) {
        return;
      }
      const item = toProviderTimelineItem(event.item, { toolCalls: session.toolCalls });
      if (!item) {
        state.options.onDiagnostic?.(`unmapped bridge timeline item: ${String(event.item.type)}`);
        return;
      }
      state.emit({ type: "timeline.item", sessionId: session.id, item });
      return;
    }
    case "permission.request":
      session.pendingAnswers.set(event.requestId, { kind: "permission" });
      state.emit({
        type: "session.permission",
        sessionId: session.id,
        request: toPermissionRequest(event),
      });
      return;
    case "question.request":
      session.pendingAnswers.set(event.requestId, {
        kind: "question",
        questions: Array.isArray(event.questions) ? event.questions : [],
      });
      state.emit({
        type: "session.permission",
        sessionId: session.id,
        request: toQuestionRequest(event),
      });
      return;
    default:
      state.options.onDiagnostic?.(`unknown bridge event: ${(event as BridgeEvent).type}`);
  }
}

/**
 * Bridge v1 publishes prompt results when a turn ends. Paseo expects the
 * admission result earlier, so the first turn-start claims the oldest prompt
 * that has no published result.
 */
function publishPromptForTurn(
  state: ConnectionState,
  session: SessionRuntime,
  turnId: string,
): void {
  for (const clientMessageId of session.pendingPrompts.keys()) {
    if (session.promptResults.has(clientMessageId)) continue;
    session.promptResults.add(clientMessageId);
    state.emit({
      type: "session.prompt_result",
      sessionId: session.id,
      clientMessageId,
      result: { type: "turn", turnId },
    });
    return;
  }
}

function handleChildExit(
  state: ConnectionState,
  session: SessionRuntime,
  info: BridgeExitInfo,
): void {
  if (session.closed) return;
  const diagnostic = info.diagnostics.trim();
  const error = {
    message: `DSH bridge exited (${info.signal ?? info.code ?? "unknown"})`,
    ...(diagnostic ? { diagnostic } : {}),
  };
  // The bridge cannot publish terminal events after its process is gone.
  for (const clientMessageId of session.pendingPrompts.keys()) {
    if (session.promptResults.has(clientMessageId)) continue;
    session.promptResults.add(clientMessageId);
    state.emit({
      type: "session.prompt_result",
      sessionId: session.id,
      clientMessageId,
      result: { type: "failed", error: { message: error.message } },
    });
  }
  session.pendingPrompts.clear();
  for (const turnId of session.activeTurns) {
    state.emit({
      type: "session.turn",
      sessionId: session.id,
      turnId,
      state: "failed",
      error,
    });
  }
  session.activeTurns.clear();
  if (!session.opened || session.runtimeFailed) return;
  session.runtimeFailed = true;
  state.emit({ type: "session.runtime_failed", sessionId: session.id, error });
}

function retireSession(state: ConnectionState, session: SessionRuntime): void {
  if (session.closed) return;
  session.closed = true;
  state.sessions.delete(session.id);
  void session.client.close().catch(() => undefined);
  state.emit({ type: "session.closed", sessionId: session.id });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

