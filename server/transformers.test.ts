import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { describe, expect, it } from "vitest";
import { dshToolCallTransformer } from "../server/transformers.js";

const context = { sessionId: "session-1" } as const;

function snapshot(overrides: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot {
  return {
    id: "call-1",
    title: "tool",
    status: "in_progress",
    input: {},
    output: {},
    locations: [],
    ...overrides,
  };
}

function transform(overrides: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot {
  const transformer = dshToolCallTransformer.toolCall;
  if (!transformer) throw new Error("missing toolCall transformer");
  return transformer(snapshot(overrides), context);
}

describe("dshToolCallTransformer", () => {
  it("maps pwsh to a shell card", () => {
    const result = transform({
      title: "pwsh",
      input: { command: "echo dsh", workdir: "/repo" },
      content: [{ type: "content", content: { type: "text", text: "dsh" } }],
    });
    expect(result.kind).toBe("execute");
    expect(result.detail).toEqual({
      type: "shell",
      command: "echo dsh",
      cwd: "/repo",
      output: "dsh",
    });
  });

  it("maps read to a file card", () => {
    const result = transform({
      title: "read",
      input: { file_path: "/repo/a.ts", offset: 2, limit: 10 },
      content: [{ type: "content", content: { type: "text", text: "2: const x = 1;" } }],
    });
    expect(result.detail).toEqual({
      type: "read",
      filePath: "/repo/a.ts",
      offset: 2,
      limit: 10,
      content: "2: const x = 1;",
    });
  });

  it("maps grep to a search card", () => {
    const result = transform({
      title: "grep",
      input: { pattern: "TODO", path: "/repo" },
      content: [{ type: "content", content: { type: "text", text: "a.ts:1: TODO" } }],
    });
    expect(result.detail).toEqual({
      type: "search",
      query: "TODO",
      toolName: "grep",
      content: "a.ts:1: TODO",
      mode: "content",
    });
  });

  it("leaves an unknown tool unchanged", () => {
    const input = snapshot({ title: "unknown_tool", input: { arbitrary: true } });
    const transformer = dshToolCallTransformer.toolCall;
    if (!transformer) throw new Error("missing toolCall transformer");
    expect(transformer(input, context)).toBe(input);
  });
});

describe("DSH config normalization", () => {
  it("drops the empty provider-default thinking option", async () => {
    const { normalizeDshCatalog } = await import("../server/transformers.js");
    const catalog = normalizeDshCatalog({
      models: [{ id: "model", label: "Model" }],
      modes: [],
      thinkingOptions: [
        { id: "", label: "Provider default" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOption: "",
    });
    expect(catalog.thinkingOptions).toEqual([{ id: "high", label: "High" }]);
    expect(catalog.defaultThinkingOption).toBeUndefined();
  });

  it("clears an empty session thinking option", async () => {
    const { normalizeDshConfig } = await import("../server/transformers.js");
    const state = normalizeDshConfig({
      model: "model",
      thinkingOption: "",
      models: [{ id: "model", label: "Model" }],
      modes: [],
      thinkingOptions: [{ id: "", label: "Provider default" }],
    });
    expect(state.thinkingOption).toBeUndefined();
    expect(state.thinkingOptions).toEqual([]);
  });
});
