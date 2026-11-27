import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderModel,
  ProviderThinkingOption,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const shellInputSchema = z
  .object({
    command: z.string(),
    description: z.string().optional(),
    workdir: z.string().optional(),
  })
  .passthrough();

const readInputSchema = z
  .object({
    file_path: z.string(),
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
  })
  .passthrough();

const writeInputSchema = z
  .object({
    file_path: z.string(),
    content: z.string(),
  })
  .passthrough();

const editInputSchema = z
  .object({
    file_path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  })
  .passthrough();

const grepInputSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
    include: z.string().optional(),
  })
  .passthrough();

const globInputSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
  })
  .passthrough();

const webSearchInputSchema = z.object({ query: z.string() }).passthrough();
const fetchInputSchema = z.object({ url: z.string() }).passthrough();

const SHELL_TOOL_NAMES = new Set(["pwsh", "bash", "shell", "exec"]);

function toolName(snapshot: AcpToolCallSnapshot): string {
  return (snapshot.name ?? snapshot.title).trim().toLowerCase();
}

function contentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const block of value) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as Record<string, unknown>;
    const inner =
      record.type === "content" && typeof record.content === "object" && record.content !== null
        ? (record.content as Record<string, unknown>)
        : record;
    if (inner.type === "text" && typeof inner.text === "string") parts.push(inner.text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function outputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return contentText(value);
}

function toolOutput(snapshot: AcpToolCallSnapshot): string | undefined {
  return contentText(snapshot.content) ?? outputText(snapshot.output);
}

function detail<T extends ProviderToolCallDetail>(
  snapshot: AcpToolCallSnapshot,
  kind: string,
  value: T,
): AcpToolCallSnapshot {
  return { ...snapshot, kind, detail: value };
}

function nonEmptyThinkingOptions(
  options: readonly ProviderThinkingOption[] | undefined,
): ProviderThinkingOption[] | undefined {
  if (!options) return undefined;
  return options.filter((option) => option.id.trim().length > 0);
}

function normalizeModels(models: readonly ProviderModel[]): ProviderModel[] {
  return models.map((model) => {
    const next: ProviderModel = { ...model };
    const thinkingOptions = nonEmptyThinkingOptions(model.thinkingOptions);
    if (thinkingOptions) next.thinkingOptions = thinkingOptions;
    if (next.defaultThinkingOptionId === "") delete next.defaultThinkingOptionId;
    return next;
  });
}

/**
 * DSH offers an empty reasoning-effort value for "provider default". Paseo
 * requires every thinking option id to be non-empty, so drop that sentinel and
 * let the absence of a value mean the provider default.
 */
export function normalizeDshCatalog(catalog: ProviderCatalog): ProviderCatalog {
  const next: ProviderCatalog = { ...catalog, models: normalizeModels(catalog.models) };
  const thinkingOptions = nonEmptyThinkingOptions(catalog.thinkingOptions);
  if (thinkingOptions) next.thinkingOptions = thinkingOptions;
  if (next.defaultThinkingOption === "") delete next.defaultThinkingOption;
  return next;
}

export function normalizeDshConfig(state: ProviderConfigState): ProviderConfigState {
  const next: ProviderConfigState = { ...state, models: normalizeModels(state.models) };
  const thinkingOptions = nonEmptyThinkingOptions(state.thinkingOptions);
  if (thinkingOptions) next.thinkingOptions = thinkingOptions;
  if (next.thinkingOption === "") delete next.thinkingOption;
  return next;
}

/**
 * DSH sends every tool call as ACP kind "other". Map its stable tool names and
 * snake_case inputs to Paseo's standard tool cards.
 */
export const dshToolCallTransformer: AcpTransformer = {
  discover(catalog) {
    return normalizeDshCatalog(catalog);
  },

  config(state) {
    return normalizeDshConfig(state);
  },

  toolCall(snapshot) {
    const name = toolName(snapshot);

    if (SHELL_TOOL_NAMES.has(name)) {
      const input = shellInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "execute", {
        type: "shell",
        command: input.data.command,
        cwd: input.data.workdir,
        output: toolOutput(snapshot),
      });
    }

    if (name === "read") {
      const input = readInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "read", {
        type: "read",
        filePath: input.data.file_path,
        offset: input.data.offset,
        limit: input.data.limit,
        content: toolOutput(snapshot),
      });
    }

    if (name === "write") {
      const input = writeInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "edit", {
        type: "write",
        filePath: input.data.file_path,
        content: input.data.content,
      });
    }

    if (name === "edit") {
      const input = editInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "edit", {
        type: "edit",
        filePath: input.data.file_path,
        oldString: input.data.old_string,
        newString: input.data.new_string,
      });
    }

    if (name === "grep") {
      const input = grepInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "search", {
        type: "search",
        query: input.data.pattern,
        toolName: "grep",
        content: toolOutput(snapshot),
        mode: "content",
      });
    }

    if (name === "glob") {
      const input = globInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "search", {
        type: "search",
        query: input.data.pattern,
        toolName: "glob",
        content: toolOutput(snapshot),
        mode: "files_with_matches",
      });
    }

    if (name === "web_search") {
      const input = webSearchInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "search", {
        type: "search",
        query: input.data.query,
        toolName: "web_search",
        content: toolOutput(snapshot),
      });
    }

    if (name === "fetch" || name === "web_fetch") {
      const input = fetchInputSchema.safeParse(snapshot.input);
      if (!input.success) return snapshot;
      return detail(snapshot, "fetch", {
        type: "fetch",
        url: input.data.url,
        result: toolOutput(snapshot),
      });
    }

    return snapshot;
  },
};
