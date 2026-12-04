import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareIsolatedDshHome } from "./home.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "paseo-dsh-home-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("isolated DSH home", () => {
  it("links profiles and sessions, copies credentials, and keeps settings out", () => {
    const source = tempRoot();
    const target = tempRoot();
    mkdirSync(join(source, "profiles", "paseo-bridge"), { recursive: true });
    writeFileSync(join(source, "profiles", "paseo-bridge", "package.json"), "{}");
    mkdirSync(join(source, "sessions"), { recursive: true });
    writeFileSync(join(source, "sessions", "session.jsonl"), "session");
    writeFileSync(join(source, ".env"), "KEY=1");
    writeFileSync(join(source, "settings.yaml"), "user: settings");
    writeFileSync(join(source, "cordis.patch.yml"), "[]");

    const prepared = prepareIsolatedDshHome(source, target);

    expect(prepared).toBe(target);
    expect(readFileSync(join(target, "profiles", "paseo-bridge", "package.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(target, "sessions", "session.jsonl"), "utf8")).toBe("session");
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("KEY=1");
    expect(readFileSync(join(target, "cordis.patch.yml"), "utf8")).toBe("[]");
    expect(() => readFileSync(join(target, "settings.yaml"), "utf8")).toThrow();

    prepareIsolatedDshHome(source, target);
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("KEY=1");
  });

  it("leaves an already-isolated home alone", () => {
    const home = tempRoot();
    expect(prepareIsolatedDshHome(home, home)).toBe(home);
  });
});
