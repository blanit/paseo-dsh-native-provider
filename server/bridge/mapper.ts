import type {
  ProviderCatalog,
  ProviderCommand,
  ProviderConfigState,
  ProviderContent,
  ProviderMetric,
  ProviderMode,
  ProviderModel,
  ProviderPermissionAction,
  ProviderPermissionRequest,
  ProviderThinkingOption,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { normalizeDshCatalog, normalizeDshConfig, mapDshToolCall } from "../transformers.js";
import {
  asBridgeDetail,
  asJsonValue,
  isRecord,
  type BridgeCatalog,
  type BridgeCommand,
  type BridgeConfigState,
  type BridgeEvent,
  type BridgeMetric,
  type BridgeMode,
  type BridgePermissionAction,
  type BridgePromptPart,
  type BridgeThinkingOption,
  type BridgeTimelineItem,
} from "./protocol.js";

type BridgePermissionEvent = Extract<BridgeEvent, { type: "permission.request" }>;
type BridgeQuestionEvent = Extract<BridgeEvent, { type: "question.request" }>;

const KNOWN_DETAIL_TYPES = new Set<ProviderToolCallDetail["type"]>([
  "shell",
  "read",
  "edit",
  "write",
  "search",
  "fetch",
  "worktree_setup",
  "sub_agent",
  "plain_text",
  "plan",
  "unknown",
]);

const TODO_STATUSES = new Set(["pending", "in_progress", "completed"] as const);

function toThinkingOption(option: BridgeThinkingOption): ProviderThinkingOption {
  return {
    id: option.id,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
  };
}

function toModel(model: BridgeCatalog["models"][number]): ProviderModel {
  return {
    id: model.id,
    label: model.label,
    ...(model.description ? { description: model.description } : {}),
    ...(model.isDefault ? { isDefault: true } : {}),
    ...(model.thinkingOptions
      ? { thinkingOptions: model.thinkingOptions.map(toThinkingOption) }
      : {}),
  };
}

function toMode(mode: BridgeMode): ProviderMode {
  return {
    id: mode.id,
    label: mode.label,
    ...(mode.description ? { description: mode.description } : {}),
    ...(mode.isUnattended ? { isUnattended: true } : {}),
  };
}

/** Maps the bridge catalog onto Paseo's catalog and drops empty thinking ids. */
export function toProviderCatalog(catalog: BridgeCatalog): ProviderCatalog {
  return normalizeDshCatalog({
    models: (catalog.models ?? []).map(toModel),
    modes: (catalog.modes ?? []).map(toMode),
    ...(catalog.thinkingOptions
      ? { thinkingOptions: catalog.thinkingOptions.map(toThinkingOption) }
      : {}),
    ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    ...(catalog.defaultMode ? { defaultMode: catalog.defaultMode } : {}),
    ...(catalog.defaultThinkingOption
      ? { defaultThinkingOption: catalog.defaultThinkingOption }
      : {}),
  });
}

/** Maps a bridge config snapshot onto Paseo's session config. */
export function toProviderConfig(config: BridgeConfigState): ProviderConfigState {
  return normalizeDshConfig({
    ...(config.model ? { model: config.model } : {}),
    ...(config.mode ? { mode: config.mode } : {}),
    ...(config.thinkingOption ? { thinkingOption: config.thinkingOption } : {}),
    models: (config.models ?? []).map(toModel),
    modes: (config.modes ?? []).map(toMode),
    thinkingOptions: (config.thinkingOptions ?? []).map(toThinkingOption),
    ...(config.providerOptions
      ? { providerOptions: config.providerOptions as Record<string, JsonValue> }
      : {}),
  });
}

/** State the mapper keeps across streamed updates of the same tool call. */
export interface TimelineMappingContext {
  toolCalls?: Map<string, { name: string; input: JsonValue }>;
}

function toToolDetail(
  item: Extract<BridgeTimelineItem, { type: "tool_call" }>,
  context: TimelineMappingContext,
): ProviderToolCallDetail {
  const detail = asBridgeDetail(item.detail);
  if (detail && KNOWN_DETAIL_TYPES.has(detail.type as ProviderToolCallDetail["type"])) {
    return detail as unknown as ProviderToolCallDetail;
  }
  const stored = context.toolCalls?.get(item.id);
  const name = item.name || stored?.name || "";
  const input = item.input === undefined ? (stored?.input ?? null) : asJsonValue(item.input);
  if (item.input !== undefined || stored) {
    context.toolCalls?.set(item.id, { name, input });
  }
  // Bridge v1 tool results carry only output, so reuse the input recorded when
  // the call started. DSH tool names and snake_case arguments map to the same
  // standard cards the ACP transformer produced.
  const outputText =
    typeof item.output === "string"
      ? item.output
      : item.output === undefined
        ? undefined
        : JSON.stringify(item.output);
  const mapped = mapDshToolCall(name, input, outputText);
  if (mapped) return mapped.detail;
  return {
    type: "unknown",
    input,
    output: asJsonValue(item.output),
  };
}

/** Maps one bridge timeline item, or undefined for an item this provider cannot draw. */
export function toProviderTimelineItem(
  item: BridgeTimelineItem,
  context: TimelineMappingContext = {},
): ProviderTimelineItem | undefined {
  switch (item.type) {
    case "user_message":
      return {
        id: item.id,
        type: "user_message",
        text: item.text,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
      };
    case "assistant_message":
      return { id: item.id, type: "assistant_message", text: item.text };
    case "reasoning":
      // The bridge reuses a message id for its reasoning and text rows; keep
      // the timeline identities distinct while preserving stable updates.
      return { id: `${item.id}:reasoning`, type: "reasoning", text: item.text };
    case "tool_call": {
      const base = {
        id: item.id,
        type: "tool_call" as const,
        callId: item.callId,
        name: item.name,
        detail: toToolDetail(item, context),
      };
      if (item.status === "failed") {
        return {
          ...base,
          status: "failed",
          error: item.error === undefined ? { message: "Tool call failed" } : asJsonValue(item.error),
        };
      }
      return { ...base, status: item.status, error: null };
    }
    case "todo":
      return {
        id: item.id,
        type: "todo",
        items: item.items.map((entry) => ({
          text: entry.text,
          completed: entry.completed,
          ...(entry.id ? { id: entry.id } : {}),
          ...(entry.status && TODO_STATUSES.has(entry.status) ? { status: entry.status } : {}),
          ...(entry.activeForm ? { activeForm: entry.activeForm } : {}),
        })),
      };
    case "compaction":
      return {
        id: item.id,
        type: "compaction",
        status: item.status,
        ...(item.trigger === "auto" || item.trigger === "manual" ? { trigger: item.trigger } : {}),
        ...(typeof item.preTokens === "number" ? { preTokens: item.preTokens } : {}),
      };
    case "error":
      return { id: item.id, type: "error", message: item.message };
    case "notification":
      return { id: item.id, type: "notification", level: item.level, message: item.message };
    case "plugin":
      return {
        id: item.id,
        type: "plugin",
        pluginId: item.pluginId,
        kind: item.kind,
        version: pluginVersion(item.version),
        data: asJsonValue(item.data),
      };
    default:
      return undefined;
  }
}

export function toProviderMetrics(metrics: readonly BridgeMetric[] | undefined): ProviderMetric[] {
  if (!metrics) return [];
  return metrics
    .filter((metric) => typeof metric.label === "string" && metric.value !== undefined)
    .map((metric) => ({
      label: metric.label,
      value: String(metric.value),
      ...(() => {
        const tone = metricTone(metric.tone);
        return tone ? { tone } : {};
      })(),
    }));
}

function metricTone(
  tone: BridgeMetric["tone"],
): ProviderMetric["tone"] | undefined {
  switch (tone) {
    case "ok":
    case "positive":
      return "ok";
    case "warning":
      return "warning";
    case "danger":
    case "negative":
      return "danger";
    case "default":
    case "neutral":
      return "default";
    default:
      return undefined;
  }
}

function pluginVersion(version: string | number | undefined): number {
  if (typeof version === "number" && Number.isFinite(version)) return version;
  const parsed = Number.parseInt(String(version ?? "1"), 10);
  return Number.isFinite(parsed) ? parsed : 1;
}

function toPermissionActions(
  actions: readonly BridgePermissionAction[] | undefined,
): ProviderPermissionAction[] | undefined {
  if (!actions) return undefined;
  const mapped = actions.flatMap((action) => {
    if (typeof action.id !== "string" || typeof action.label !== "string") return [];
    const behavior =
      action.behavior ??
      (action.id === "allow" ? "allow" : action.id === "reject" || action.id === "deny" ? "deny" : undefined);
    if (!behavior) return [];
    const variant: ProviderPermissionAction["variant"] =
      action.variant ?? (behavior === "allow" ? "primary" : "danger");
    return [
      {
        id: action.id,
        label: action.label,
        behavior,
        ...(variant ? { variant } : {}),
        ...(action.intent ? { intent: action.intent } : {}),
      },
    ];
  });
  return mapped.length > 0 ? mapped : undefined;
}

export function toPermissionRequest(event: BridgePermissionEvent): ProviderPermissionRequest {
  const detail = event.detail;
  const objectDetail = asBridgeDetail(detail);
  const detailType = objectDetail?.type as ProviderToolCallDetail["type"] | undefined;
  return {
    id: event.requestId,
    name: event.name,
    kind: "tool",
    ...(event.title ? { title: event.title } : {}),
    ...(event.description ? { description: event.description } : {}),
    ...(event.input ? { input: event.input } : {}),
    ...(objectDetail && detailType && KNOWN_DETAIL_TYPES.has(detailType)
      ? { detail: objectDetail as unknown as ProviderToolCallDetail }
      : typeof detail === "string" && detail.length > 0
        ? { detail: { type: "plain_text" as const, label: "Reason", text: detail } }
        : {}),
    actions: toPermissionActions(event.actions) ?? [
      { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ],
  };
}

export function toQuestionRequest(event: BridgeQuestionEvent): ProviderPermissionRequest {
  const questions = Array.isArray(event.questions)
    ? event.questions.map(withAnswerKey)
    : event.questions;
  const count = Array.isArray(questions) ? questions.length : 0;
  return {
    id: event.requestId,
    name: "question",
    kind: "question",
    title: "DSH needs an answer",
    description:
      count === 1
        ? "The agent asked a question before continuing."
        : `The agent asked ${count} questions before continuing.`,
    input: { questions: asJsonValue(questions) },
    actions: [
      { id: "allow", label: "Answer", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Skip", behavior: "deny", variant: "danger" },
    ],
  };
}

/** Expose native slash commands to Paseo's composer. */
export function toProviderCommands(commands: readonly BridgeCommand[] | undefined): ProviderCommand[] {
  return (commands ?? []).map((command) => ({
    name: command.name,
    description: command.description,
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
  }));
}

/** Paseo keys question answers by header; give headerless questions a stable one. */
function withAnswerKey(question: unknown): unknown {
  if (!isRecord(question)) return question;
  const header =
    typeof question.header === "string" && question.header.trim().length > 0
      ? question.header
      : typeof question.id === "string" && question.id.trim().length > 0
        ? question.id
        : "Question";
  return { ...question, header };
}

/** Converts prompt content, including attachments the bridge cannot carry as structured parts. */
export function toBridgePromptContent(content: readonly ProviderContent[]): BridgePromptPart[] {
  const parts: BridgePromptPart[] = [];
  for (const part of content) {
    if (part.type === "image") {
      parts.push({ type: "image", data: part.data, mimeType: part.mimeType });
      continue;
    }
    parts.push({ type: "text", text: renderContentAsText(part) });
  }
  // Bridge v1 rejects an empty content array.
  if (parts.length === 0) parts.push({ type: "text", text: "" });
  return parts;
}

function renderContentAsText(part: ProviderContent): string {
  if (part.type === "text") {
    return "mimeType" in part && part.title ? `${part.title}\n${part.text}` : part.text;
  }
  if (part.type === "image") return `[image ${part.mimeType}]`;
  switch (part.type) {
    case "uploaded_file":
      return `Attached file: ${part.path} (${part.mimeType}, ${part.size} bytes)`;
    case "review": {
      const comments = part.comments
        .map(
          (comment) =>
            `${comment.filePath}:${comment.lineNumber} (${comment.side})\n${comment.body}`,
        )
        .join("\n\n");
      return `Code review (${part.mode}${part.baseRef ? ` against ${part.baseRef}` : ""}):\n${comments}`;
    }
    case "forge_change_request":
      return `Change request ${part.url}\n${part.title}${part.body ? `\n${part.body}` : ""}`;
    case "forge_issue":
      return `Issue ${part.url}\n${part.title}${part.body ? `\n${part.body}` : ""}`;
    case "github_pr":
      return `GitHub pull request ${part.url}\n${part.title}${part.body ? `\n${part.body}` : ""}`;
    case "github_issue":
      return `GitHub issue ${part.url}\n${part.title}${part.body ? `\n${part.body}` : ""}`;
    default:
      return JSON.stringify(part);
  }
}
