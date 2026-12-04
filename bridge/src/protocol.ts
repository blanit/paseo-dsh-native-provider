/**
 * Wire vocabulary of the DSH <-> Paseo bridge protocol, version 1.
 *
 * This module is the single source of truth for the contract: parameter, result,
 * event, and timeline types plus the validators that reject malformed client
 * input before any native DSH service is touched. It has no DSH imports so the
 * protocol can be unit-tested and reused by the Paseo provider side.
 *
 * @module dsh-paseo-bridge/protocol
 */

/** Wire protocol version served by this bridge. */
export const PROTOCOL_VERSION = 1;

/** Stable server identity reported by `initialize`. */
export const SERVER_NAME = 'dsh-paseo-bridge';

/** Wire notification method carrying every server event. */
export const EVENT_METHOD = 'event';

/** JSON-RPC error code for caller-correctable input. */
export const INVALID_PARAMS = -32602;

/** JSON-RPC error code for unknown methods. */
export const METHOD_NOT_FOUND = -32601;

/** JSON-RPC error code for server-side failure. */
export const INTERNAL_ERROR = -32603;

/** A request failure that carries its JSON-RPC error code. */
export class BridgeRequestError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'BridgeRequestError';
    this.code = code;
    this.data = data;
  }
}

/** Build an invalid-params failure. */
export function invalidParams(message: string): BridgeRequestError {
  return new BridgeRequestError(INVALID_PARAMS, message);
}

/** Build an internal failure. */
export function internalError(message: string): BridgeRequestError {
  return new BridgeRequestError(INTERNAL_ERROR, message);
}

// ---------------------------------------------------------------------------
// Shared option vocabulary
// ---------------------------------------------------------------------------

/** One selectable reasoning level of an exact model route. */
export interface ThinkingOption {
  id: string;
  label: string;
  description?: string;
}

/** One selectable model. `id` is `"<provider>/<model>"`. */
export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: ThinkingOption[];
}

/** One selectable session mode. Modes map to DSH permission presets. */
export interface ModeOption {
  id: string;
  label: string;
  description?: string;
  isUnattended?: boolean;
}

/** Complete catalog reply. */
export interface CatalogResult {
  models: ModelOption[];
  modes: ModeOption[];
  thinkingOptions: ThinkingOption[];
  defaultModel?: string;
  defaultMode?: string;
  defaultThinkingOption?: string;
}

/** Complete configuration state of one bridge session. */
export interface BridgeConfigState {
  model?: string;
  mode?: string;
  thinkingOption?: string;
  models: ModelOption[];
  modes: ModeOption[];
  thinkingOptions: ThinkingOption[];
  providerOptions?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// MCP server declarations
// ---------------------------------------------------------------------------

/** One stdio MCP server declaration. */
export interface McpStdioServer {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** One Streamable HTTP MCP server declaration. */
export interface McpHttpServer {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

/** Either supported MCP transport. */
export type McpServer = McpStdioServer | McpHttpServer;

// ---------------------------------------------------------------------------
// Timeline items
// ---------------------------------------------------------------------------

/** One durable todo entry, mirrored from the native `todo/write` snapshot. */
export interface BridgeTodoEntry {
  text: string;
  completed: boolean;
  id?: string;
  status?: string;
  activeForm?: string;
}

/** One ordered timeline entry of a bridge session. */
export type BridgeTimelineItem =
  | { type: 'user_message'; id: string; text: string; clientMessageId?: string }
  | { type: 'assistant_message'; id: string; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | {
      type: 'tool_call';
      id: string;
      callId: string;
      name: string;
      status: 'running' | 'completed' | 'failed' | 'canceled';
      detail?: string;
      input?: unknown;
      output?: string;
      error?: string;
    }
  | { type: 'todo'; id: string; items: BridgeTodoEntry[] }
  | {
      type: 'compaction';
      id: string;
      status: 'loading' | 'completed';
      trigger?: string;
      preTokens?: number;
    }
  | { type: 'error'; id: string; message: string }
  | { type: 'notification'; id: string; level: 'info' | 'warning' | 'error'; message: string }
  | { type: 'plugin'; id: string; pluginId: string; kind: string; version?: string; data: unknown };

/** Terminal state of one turn. */
export type TurnState = 'started' | 'completed' | 'failed' | 'canceled';

/** One metric row shown beside a session. */
export interface BridgeMetric {
  label: string;
  value: string | number;
  tone?: 'neutral' | 'positive' | 'warning' | 'negative';
}

/** One native slash command advertised to the client. */
export interface BridgeCommand {
  name: string;
  description: string;
  argumentHint?: string;
}

/** A permission action offered to the client. */
export interface PermissionAction {
  id: 'allow' | 'reject';
  label: string;
  description?: string;
}

/** Every server notification payload shape. */
export type BridgeEvent =
  | {
      type: 'session.opened';
      sessionId: string;
      capabilities: string[];
      restoration: 'core' | 'parent';
      cwd: string;
      title?: string;
      persistence?: BridgePersistence;
      parentSessionId?: string;
      toolCallId?: string;
    }
  | { type: 'session.config'; sessionId: string; config: BridgeConfigState }
  | { type: 'session.ready'; sessionId: string }
  | { type: 'session.closed'; sessionId: string }
  | { type: 'session.runtime_failed'; sessionId: string; error: { message: string; diagnostic?: string } }
  | {
      type: 'session.prompt_result';
      sessionId: string;
      clientMessageId: string;
      result:
        | { type: 'turn'; turnId: string }
        | { type: 'completed' }
        | { type: 'failed'; error: { message: string } };
    }
  | { type: 'session.turn'; sessionId: string; turnId: string; state: TurnState; metrics?: BridgeMetric[] }
  | { type: 'session.metrics'; sessionId: string; metrics: BridgeMetric[] }
  | { type: 'timeline.item'; sessionId: string; item: BridgeTimelineItem }
  | {
      type: 'permission.request';
      requestId: string;
      sessionId: string;
      name: string;
      title?: string;
      description?: string;
      input?: unknown;
      detail?: string;
      actions?: PermissionAction[];
    }
  | { type: 'question.request'; requestId: string; sessionId: string; questions: unknown[] };

// ---------------------------------------------------------------------------
// Request parameters and results
// ---------------------------------------------------------------------------

/** Persistence token handed back on resume. */
export interface BridgePersistence {
  version: 1;
  data: { sessionId: string };
}

/** `initialize` parameters. */
export interface InitializeParams {
  protocolVersion: number;
  cwd?: string;
}

/** `initialize` result. */
export interface InitializeResult {
  serverInfo: { name: string; version: string };
  protocolVersion: number;
  capabilities: string[];
}

/** `catalog` parameters. */
export interface CatalogParams {
  cwd: string;
}

/** One ordered prompt content block. */
export type PromptContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

/** Prompt input variants. */
export type PromptInput =
  | { type: 'message'; content: PromptContent[] }
  | { type: 'command'; name: string; arguments: string };

/** `session/prompt` prompt payload. */
export interface PromptPayload {
  clientMessageId: string;
  delivery: 'auto' | 'steer';
  input: PromptInput;
  outputSchema?: Record<string, unknown>;
}

/** `session/open` parameters: the shared per-session context plus identity. */
export interface SessionOpenParams extends SessionContextParams {
  sessionId: string;
  cwd: string;
  persist: boolean;
  mcpServers: Record<string, McpServer>;
}

/** `session/open` result. */
export interface SessionOpenResult {
  config: BridgeConfigState;
  persistence?: BridgePersistence;
  capabilities: string[];
  commands: BridgeCommand[];
}

/** `session/resume` parameters: the persistence token plus the same per-session context. */
export interface SessionResumeParams extends SessionContextParams {
  sessionId: string;
  persistence: BridgePersistence;
  cwd: string;
}

/** `session/resume` result. */
export interface SessionResumeResult {
  config: BridgeConfigState;
  capabilities: string[];
  commands: BridgeCommand[];
}

/** `session/configure` changes. */
export interface SessionConfigureChanges {
  model?: string | null;
  mode?: string | null;
  thinkingOption?: string | null;
  providerOptions?: Record<string, unknown>;
}

/** `session/list` parameters. */
export interface SessionListParams {
  cwd?: string;
  query?: string;
  limit?: number;
}

/** One listed persisted session. */
export interface SessionListItem {
  persistence: BridgePersistence;
  cwd: string;
  title?: string;
  description?: string;
  updatedAt?: string;
}

/** `session/list` result. */
export interface SessionListResult {
  sessions: SessionListItem[];
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

type Params = Record<string, unknown>;

/** Normalize JSON-RPC params to a plain record. */
export function asParams(value: unknown): Params {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Params) : {};
}

function requireString(params: Params, field: string): string {
  const value = params[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidParams(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(params: Params, field: string): string | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidParams(`${field} must be a string`);
  return value;
}

function optionalRecord(params: Params, field: string): Record<string, unknown> | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalidParams(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringRecord(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidParams(`${field} must be an object`);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') throw invalidParams(`${field}.${key} must be a string`);
    result[key] = entry;
  }
  return result;
}

/** Parse one MCP server declaration. */
export function parseMcpServer(name: string, value: unknown): McpServer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidParams(`mcpServers.${name} must be an object`);
  }
  const server = value as Params;
  const type = server['type'];
  if (type === 'stdio') {
    const command = server['command'];
    if (typeof command !== 'string' || command.length === 0) {
      throw invalidParams(`mcpServers.${name}.command must be a non-empty string`);
    }
    const args = server['args'];
    if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
      throw invalidParams(`mcpServers.${name}.args must be a string array`);
    }
    const env = stringRecord(server['env'], `mcpServers.${name}.env`);
    const stdio: McpStdioServer = {
      type: 'stdio',
      command,
      ...(args === undefined ? {} : { args: args as string[] }),
      ...(env === undefined ? {} : { env }),
    };
    return stdio;
  }
  if (type === 'http') {
    const url = server['url'];
    if (typeof url !== 'string' || url.length === 0) {
      throw invalidParams(`mcpServers.${name}.url must be a non-empty string`);
    }
    const headers = stringRecord(server['headers'], `mcpServers.${name}.headers`);
    return { type: 'http', url, ...(headers === undefined ? {} : { headers }) };
  }
  throw invalidParams(`mcpServers.${name}.type must be "stdio" or "http"`);
}

/** Parse one MCP server map. */
export function parseMcpServers(value: unknown): Record<string, McpServer> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidParams('mcpServers must be an object');
  const result: Record<string, McpServer> = {};
  for (const [name, server] of Object.entries(value as Record<string, unknown>)) {
    result[name] = parseMcpServer(name, server);
  }
  return result;
}

/** Validate `initialize` parameters. */
export function parseInitialize(params: Params): InitializeParams {
  const version = params['protocolVersion'];
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw invalidParams('protocolVersion must be an integer');
  }
  return { protocolVersion: version, ...(optionalString(params, 'cwd') === undefined ? {} : { cwd: optionalString(params, 'cwd')! }) };
}

/** Validate `catalog` parameters. */
export function parseCatalog(params: Params): CatalogParams {
  return { cwd: requireString(params, 'cwd') };
}

/** Per-session context shared by `session/open` and `session/resume`. */
export interface SessionContextParams {
  model?: string;
  mode?: string;
  thinkingOption?: string;
  systemPrompt?: string;
  providerOptions?: Record<string, unknown>;
  mcpServers: Record<string, McpServer>;
  toolPolicy?: { preapproved: Array<{ kind: 'mcp'; server: string; tool: string }> };
  title?: string;
}

/**
 * Validate the per-session context both entry points accept.
 *
 * `session/resume` accepts the same context as `session/open` so a reloaded
 * agent keeps its system prompt, MCP servers, tool policy, and title.
 */
export function parseSessionContext(params: Params): SessionContextParams {
  const toolPolicy = params['toolPolicy'];
  if (toolPolicy !== undefined && toolPolicy !== null) {
    const policy = toolPolicy as Params;
    const preapproved = policy['preapproved'];
    if (!Array.isArray(preapproved)) throw invalidParams('toolPolicy.preapproved must be an array');
    for (const entry of preapproved) validatePreapproved(entry);
  }
  const model = optionalString(params, 'model');
  const mode = optionalString(params, 'mode');
  const thinkingOption = optionalString(params, 'thinkingOption');
  const systemPrompt = optionalString(params, 'systemPrompt');
  const providerOptions = optionalRecord(params, 'providerOptions');
  const title = optionalString(params, 'title');
  const validatedPolicy = params['toolPolicy'] as SessionContextParams['toolPolicy'];
  return {
    mcpServers: parseMcpServers(params['mcpServers']),
    ...(model === undefined ? {} : { model }),
    ...(mode === undefined ? {} : { mode }),
    ...(thinkingOption === undefined ? {} : { thinkingOption }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
    ...(title === undefined ? {} : { title }),
    ...(validatedPolicy === undefined ? {} : { toolPolicy: validatedPolicy }),
  };
}

/** Validate `session/open` parameters. */
export function parseSessionOpen(params: Params): SessionOpenParams {
  const persist = params['persist'];
  if (persist !== undefined && typeof persist !== 'boolean') throw invalidParams('persist must be a boolean');
  return {
    sessionId: requireString(params, 'sessionId'),
    cwd: requireString(params, 'cwd'),
    persist: persist !== false,
    ...parseSessionContext(params),
  };
}

function validatePreapproved(entry: unknown): void {
  if (entry === null || typeof entry !== 'object') throw invalidParams('toolPolicy.preapproved entries must be objects');
  const record = entry as Params;
  if (record['kind'] !== 'mcp') throw invalidParams('toolPolicy.preapproved entries must have kind "mcp"');
  if (typeof record['server'] !== 'string') throw invalidParams('toolPolicy.preapproved entries need a server name');
  if (typeof record['tool'] !== 'string') throw invalidParams('toolPolicy.preapproved entries need a tool name');
}

/** Parse one persistence token. */
export function parsePersistence(value: unknown): BridgePersistence {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidParams('persistence must be an object');
  }
  const token = value as Params;
  if (token['version'] !== 1) throw invalidParams('persistence.version must be 1');
  const data = token['data'];
  if (data === null || typeof data !== 'object') throw invalidParams('persistence.data must be an object');
  return { version: 1, data: { sessionId: requireString(data as Params, 'sessionId') } };
}

/** Validate `session/resume` parameters. */
export function parseSessionResume(params: Params): SessionResumeParams {
  const sessionId = requireString(params, 'sessionId');
  const persistence = parsePersistence(params['persistence']);
  const cwd = requireString(params, 'cwd');
  if (persistence.data.sessionId !== sessionId) {
    throw invalidParams('persistence.data.sessionId must match sessionId');
  }
  return { sessionId, persistence, cwd, ...parseSessionContext(params) };
}

/** Validate `session/configure` parameters. */
export function parseSessionConfigure(params: Params): {
  sessionId: string;
  changes: SessionConfigureChanges;
} {
  const sessionId = requireString(params, 'sessionId');
  const raw = params['changes'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidParams('changes must be an object');
  }
  const changes = raw as Params;
  const readNullable = (field: string): string | null | undefined => {
    const value = changes[field];
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string' || value.length === 0) throw invalidParams(`changes.${field} must be a string or null`);
    return value;
  };
  const providerOptions = changes['providerOptions'];
  if (providerOptions !== undefined && (providerOptions === null || typeof providerOptions !== 'object' || Array.isArray(providerOptions))) {
    throw invalidParams('changes.providerOptions must be an object');
  }
  const model = readNullable('model');
  const mode = readNullable('mode');
  const thinkingOption = readNullable('thinkingOption');
  const changes2: SessionConfigureChanges = {
    ...(model === undefined ? {} : { model }),
    ...(mode === undefined ? {} : { mode }),
    ...(thinkingOption === undefined ? {} : { thinkingOption }),
    ...(providerOptions === undefined ? {} : { providerOptions: providerOptions as Record<string, unknown> }),
  };
  return { sessionId, changes: changes2 };
}

/** Validate `session/prompt` parameters. */
export function parseSessionPrompt(params: Params): { sessionId: string; prompt: PromptPayload } {
  const sessionId = requireString(params, 'sessionId');
  const raw = params['prompt'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalidParams('prompt must be an object');
  const prompt = raw as Params;
  const clientMessageId = requireString(prompt, 'clientMessageId');
  const delivery = prompt['delivery'] ?? 'auto';
  if (delivery !== 'auto' && delivery !== 'steer') throw invalidParams('prompt.delivery must be "auto" or "steer"');
  const input = prompt['input'];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalidParams('prompt.input must be an object');
  return {
    sessionId,
    prompt: {
      clientMessageId,
      delivery,
      input: parsePromptInput(input as Params),
      ...(optionalRecord(prompt, 'outputSchema') === undefined
        ? {}
        : { outputSchema: optionalRecord(prompt, 'outputSchema')! }),
    },
  };
}

function parsePromptInput(input: Params): PromptInput {
  const type = input['type'];
  if (type === 'message') {
    const content = input['content'];
    if (!Array.isArray(content) || content.length === 0) throw invalidParams('prompt.input.content must be a non-empty array');
    return { type: 'message', content: content.map((block, index) => parseContentBlock(block, index)) };
  }
  if (type === 'command') {
    const name = requireString(input, 'name');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw invalidParams('prompt.input.name must be a lowercase command name');
    const args = input['arguments'];
    if (args !== undefined && typeof args !== 'string') throw invalidParams('prompt.input.arguments must be a string');
    return { type: 'command', name, arguments: typeof args === 'string' ? args : '' };
  }
  throw invalidParams('prompt.input.type must be "message" or "command"');
}

function parseContentBlock(block: unknown, index: number): PromptContent {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) {
    throw invalidParams(`prompt.input.content[${index}] must be an object`);
  }
  const record = block as Params;
  if (record['type'] === 'text') {
    if (typeof record['text'] !== 'string') throw invalidParams(`prompt.input.content[${index}].text must be a string`);
    return { type: 'text', text: record['text'] };
  }
  if (record['type'] === 'image') {
    const data = record['data'];
    const mimeType = record['mimeType'];
    if (typeof data !== 'string' || data.length === 0) {
      throw invalidParams(`prompt.input.content[${index}].data must be a non-empty base64 string`);
    }
    if (typeof mimeType !== 'string') throw invalidParams(`prompt.input.content[${index}].mimeType must be a string`);
    return { type: 'image', data, mimeType };
  }
  throw invalidParams(`prompt.input.content[${index}].type must be "text" or "image"`);
}

/** Validate `session/cancel`, `session/close`, and other id-only requests. */
export function parseSessionId(params: Params): string {
  return requireString(params, 'sessionId');
}

/** Validate `session/list` parameters. */
export function parseSessionList(params: Params): SessionListParams {
  const limit = params['limit'];
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)) {
    throw invalidParams('limit must be a positive integer');
  }
  return {
    ...(optionalString(params, 'cwd') === undefined ? {} : { cwd: optionalString(params, 'cwd')! }),
    ...(optionalString(params, 'query') === undefined ? {} : { query: optionalString(params, 'query')! }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** Validate `permission/respond` parameters. */
export function parsePermissionResponse(params: Params): { requestId: string; response: unknown } {
  return { requestId: requireString(params, 'requestId'), response: params['response'] };
}

/** Validate `question/respond` parameters. */
export function parseQuestionResponse(params: Params): { requestId: string; result: unknown } {
  return { requestId: requireString(params, 'requestId'), result: params['result'] };
}

/** Read one permission decision from a client response. */
export function permissionDecisionOf(response: unknown): 'allow' | 'reject' {
  if (response === 'allow' || response === 'reject') return response;
  if (response !== null && typeof response === 'object') {
    const action = (response as Params)['action'];
    if (action === 'allow' || action === 'reject') return action;
  }
  throw invalidParams('permission response must be "allow", "reject", or { action: "allow" | "reject" }');
}
