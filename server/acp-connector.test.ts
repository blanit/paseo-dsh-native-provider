import { describe, expect, it } from "vitest";
import { normalizeConfigOptions } from "./acp-connector.js";

describe("normalizeConfigOptions", () => {
  it("replaces the empty reasoning default with a non-empty sentinel", () => {
    const normalized = normalizeConfigOptions([
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        type: "select",
        currentValue: "",
        options: [
          { value: "", name: "Provider default" },
          { value: "high", name: "High" },
        ],
      },
    ]) as Array<Record<string, unknown>>;
    expect(normalized[0]?.currentValue).toBe("provider-default");
    expect(normalized[0]?.options).toEqual([
      { value: "provider-default", name: "Provider default" },
      { value: "high", name: "High" },
    ]);
  });

  it("walks grouped options", () => {
    const normalized = normalizeConfigOptions([
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        type: "select",
        currentValue: "high",
        options: [
          {
            group: "model",
            name: "Model",
            options: [{ value: "", name: "Provider default" }],
          },
        ],
      },
    ]) as Array<Record<string, unknown>>;
    expect(normalized[0]?.options).toEqual([
      {
        group: "model",
        name: "Model",
        options: [{ value: "provider-default", name: "Provider default" }],
      },
    ]);
  });

  it("leaves unrelated options unchanged", () => {
    const input = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "",
        options: [{ value: "", name: "Empty model" }],
      },
    ];
    expect(normalizeConfigOptions(input)).toEqual(input);
  });
});
