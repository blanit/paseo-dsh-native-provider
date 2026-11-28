import type { JsonValue } from "@getpaseo/protocol/agent-types";

/**
 * Wire contract between this Paseo provider and the DSH bridge plugin.
 * Transport: JSON-RPC 2.0, one JSON object per newline over the child's stdio.
 */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;

export type BridgeCapability = string;

export interface BridgeModel {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: BridgeThinkingOption[];
}

export interface BridgeThinkingOption {
  id: string;
  label: string;
  description?: string;
}

export interface BridgeMode {
  id: string;
  label: string;
  description?: string;
  isUnattended?: boolean;
}

export interface BridgeCatalog {
  models: BridgeModel[];
  modes: BridgeMode[];
  thinkingOptions: BridgeThinkingOption[];
  defaultModel?: string;
  defaultMode?: string;
  defaultThinkingOption?: string;
}

export interface BridgeConfigState {
  model?: string;
  mode?: string;
  thinkingOption?: string;
  models: BridgeModel[];
  modes: BridgeMode[];
  thinkingOptions: BridgeThinkingOption[];
  controls?: JsonValue[];
  providerOptions?: Record<string, JsonValue>;
}

export type BridgeMcpServer =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      type: "http";
      url: string;
      headers?: Record<string, string>;
    };

export interface BridgeToolPolicy {
  preapproved: Array<{ kind: "mcp"; server: string; tool: string }>;
}

export interface BridgeInitializeResult {
  serverInfo: { name: string; version: string };
  protocolVersion: number;
  capabilities: BridgeCapability[];
}

/** Per-session context shared by `session/open` and `session/resume`. */
export interface BridgeSessionContext {
  model?: string;
  mode?: string;
  thinkingOption?: string;
  systemPrompt?: string;
  providerOptions?: Record<string, unknown>;
  mcpServers?: Record<string, BridgeMcpServer>;
  toolPolicy?: BridgeToolPolicy;
  title?: string;
}

export interface BridgeSessionOpenParams extends BridgeSessionContext {
  sessionId: string;
  cwd: string;
  persist: boolean;
}

export interface BridgePersistence {
  version: 1;
  data: { sessionId: string };
}

export interface BridgeCommand {
  name: string;
  description: string;
  argumentHint?: string;
}

export interface BridgeSessionOpenResult {
  config: BridgeConfigState;
  persistence?: BridgePersistence;
  capabilities: BridgeCapability[];
  commands?: BridgeCommand[];
}

export interface BridgeSessionResumeParams extends BridgeSessionContext {
  sessionId: string;
  persistence: BridgePersistence;
  cwd: string;
}

export interface BridgePromptPartText {
  type: "text";
  text: string;
}

export interface BridgePromptPartImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type BridgePromptPart = BridgePromptPartText | BridgePromptPartImage;

export interface BridgePrompt {
  clientMessageId: string;
  delivery: "auto" | "steer";
  input:
    | { type: "message"; content: BridgePromptPart[] }
    | { type: "command"; name: string; arguments: string };
  outputSchema?: JsonValue;
}

export interface BridgeSessionPromptResult {
  turnId?: string;
}

export interface BridgeConfigChanges {
  model?: string | null;
  mode?: string | null;
  thinkingOption?: string | null;
  providerOptions?: Record<string, JsonValue>;
}

export interface BridgeSessionSummary {
  persistence: BridgePersistence;
  cwd: string;
  title?: string;
  description?: string;
  updatedAt?: string;
}

export type BridgeTodoStatus = "pending" | "in_progress" | "completed";

export type BridgeTimelineItem =
  | { type: "user_message"; id: string; text: string; clientMessageId?: string }
  | { type: "assistant_message"; id: string; text: string }
  | { type: "reasoning"; id: string; text: string }
  | {
      type: "tool_call";
      id: string;
      callId: string;
      name: string;
      status: "running" | "completed" | "failed" | "canceled";
      /** Bridge v1 sends a reason string; an object detail is accepted for forward compatibility. */
      detail?: unknown;
      input?: unknown;
      output?: unknown;
      error?: unknown;
    }
  | {
      type: "todo";
      id: string;
      items: Array<{
        text: string;
        completed: boolean;
        id?: string;
        status?: BridgeTodoStatus;
        activeForm?: string;
      }>;
    }
  | {
      type: "compaction";
      id: string;
      status: "loading" | "completed";
      trigger?: string;
      preTokens?: number;
    }
  | { type: "error"; id: string; message: string }
  | { type: "notification"; id: string; level: "info" | "warning" | "error"; message: string }
  | {
      type: "plugin";
      id: string;
      pluginId: string;
      kind: string;
      version?: string | number;
      data: unknown;
    };

export interface BridgeMetric {
  label: string;
  value: string | number;
  tone?: "neutral" | "positive" | "warning" | "negative" | "default" | "ok" | "danger";
}

export interface BridgePermissionAction {
  id: string;
  label: string;
  description?: string;
  behavior?: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface BridgeToolCallDetail extends Record<string, JsonValue> {
  type: string;
}

export type BridgeEvent =
  | {
      type: "session.opened";
      sessionId: string;
      parentSessionId?: string;
      toolCallId?: string;
      capabilities: BridgeCapability[];
      restoration: "core" | "parent";
      persistence?: BridgePersistence;
      title?: string;
      cwd: string;
    }
  | { type: "session.config"; sessionId: string; config: BridgeConfigState }
  | { type: "session.ready"; sessionId: string }
  | { type: "session.closed"; sessionId: string }
  | {
      type: "session.runtime_failed";
      sessionId: string;
      error: { message: string; diagnostic?: string };
    }
  | {
      type: "session.prompt_result";
      sessionId: string;
      clientMessageId: string;
      result:
        | { type: "turn"; turnId: string }
        | { type: "completed" }
        | { type: "failed"; error: { message: string } };
    }
  | {
      type: "session.turn";
      sessionId: string;
      turnId: string;
      state: "started" | "completed" | "failed" | "canceled";
      metrics?: BridgeMetric[];
    }
  | { type: "session.metrics"; sessionId: string; metrics: BridgeMetric[] }
  | { type: "timeline.item"; sessionId: string; item: BridgeTimelineItem }
  | {
      type: "permission.request";
      requestId: string;
      sessionId: string;
      name: string;
      title?: string;
      description?: string;
      input?: Record<string, JsonValue>;
      detail?: unknown;
      actions?: BridgePermissionAction[];
    }
  | {
      type: "question.request";
      requestId: string;
      sessionId: string;
      questions: JsonValue[];
    };

export interface BridgeEventEnvelope {
  sessionId: string;
  event: BridgeEvent;
}

export interface BridgeRequestErrorData {
  code: number;
  message: string;
  data?: JsonValue;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asJsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return null;
  }
}

/** Normalizes an unknown bridge timeline detail into a JSON-safe record. */
export function asBridgeDetail(value: unknown): BridgeToolCallDetail | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  return asJsonValue(value) as BridgeToolCallDetail;
}
