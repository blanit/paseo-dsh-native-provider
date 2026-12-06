import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Command used when Paseo has no provider launch override. */
export const DSH_BRIDGE_COMMAND = ["dsh", "--profile", "paseo-bridge"] as const;

/** Oldest DSH release whose bridge service is part of the supported surface. */
export const DSH_MIN_VERSION = "0.2.2-rc.1";

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

function parseVersion(value: string): ParsedVersion | null {
  const normalized = value.trim().replace(/^v/i, "").split("+", 1)[0];
  const [corePart, prePart = ""] = normalized.split("-", 2);
  const parts = corePart.split(".").map((part) => Number(part));
  if (
    parts.length === 0 ||
    parts.length > 3 ||
    parts.some((part) => !Number.isInteger(part) || part < 0)
  ) {
    return null;
  }
  const pre = prePart.length > 0 ? prePart.split(".") : [];
  if (pre.some((part) => part.length === 0)) return null;
  return {
    core: [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0],
    pre,
  };
}

function comparePre(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b);
      if (difference !== 0) return difference < 0 ? -1 : 1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/** Compare two DSH versions using semver precedence; returns null for invalid input. */
export function compareDshVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index] - b.core[index];
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return comparePre(a.pre, b.pre);
}

export function isSupportedDshVersion(version: string): boolean {
  const comparison = compareDshVersions(version, DSH_MIN_VERSION);
  return comparison !== null && comparison >= 0;
}

export const dshRuntimeInspect = defineRpc({
  name: "dsh-runtime.inspect",
  input: z.object({}).strict(),
  output: z
    .object({
      command: z.string(),
      version: z.string().nullable(),
      supported: z.boolean(),
      minimum: z.string(),
      error: z.string().nullable(),
    })
    .strict(),
});
