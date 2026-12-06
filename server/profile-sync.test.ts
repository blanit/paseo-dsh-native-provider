import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyProfileSyncHandler,
  inspectProfileSyncHandler,
} from "./profile-sync.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "paseo-profile-sync-"));
  roots.push(root);
  return root;
}

function writeProfile(root: string, name: string, pkg: Record<string, unknown>): void {
  const dir = join(root, "profiles", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env.DSH_HOME;
  delete process.env.DSH_PASEO_HOME;
});

describe("profile sync RPC", () => {
  it("inspects and applies selected files and bundles", () => {
    const source = tempRoot();
    const target = tempRoot();
    writeProfile(source, "desktop", {
      dependencies: { "dsh-notify-me": "1.28.5" },
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-notify-me"] } },
    });
    writeProfile(target, "paseo-bridge", {
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-paseo-bridge"] } },
    });
    writeFileSync(join(source, "settings.yaml"), "agent-default-model: {}\n");
    writeFileSync(join(source, ".env"), "TOKEN=secret\n");
    process.env.DSH_HOME = source;
    process.env.DSH_PASEO_HOME = target;

    const inspected = inspectProfileSyncHandler({ sourceProfile: "desktop" });
    expect(inspected.sourceBundles).toContain("dsh-notify-me");
    expect(inspected.targetBundles).not.toContain("dsh-notify-me");
    expect(inspected.files.find((file) => file.name === ".env")?.sourceExists).toBe(true);
    expect(inspected.files.find((file) => file.name === ".env")?.differs).toBe(true);
    expect(inspected.settingsDiffers).toBe(true);

    const result = applyProfileSyncHandler({
      sourceProfile: "desktop",
      syncSettings: true,
      files: [".env"],
      addBundles: ["dsh-notify-me"],
      removeBundles: [],
    });
    expect(result.plan).toEqual(
      expect.arrayContaining(["add bundle dsh-notify-me", "copy settings.yaml", "copy .env"]),
    );
    const targetPackage = JSON.parse(
      readFileSync(join(target, "profiles", "paseo-bridge", "package.json"), "utf8"),
    );
    expect(targetPackage.dsh.profile.bundles).toContain("dsh-notify-me");
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("TOKEN=secret\n");
    expect(readFileSync(join(target, "settings.yaml"), "utf8")).toBe("agent-default-model: {}\n");
  });

  it("leaves settings alone when syncSettings is false", () => {
    const source = tempRoot();
    const target = tempRoot();
    writeProfile(source, "desktop", {
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } },
    });
    writeProfile(target, "paseo-bridge", {
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-paseo-bridge"] } },
    });
    writeFileSync(join(source, "settings.yaml"), "agent-default-model: {}\n");
    process.env.DSH_HOME = source;
    process.env.DSH_PASEO_HOME = target;

    const result = applyProfileSyncHandler({
      sourceProfile: "desktop",
      syncSettings: false,
      files: [],
      addBundles: [],
      removeBundles: [],
    });
    expect(result.plan).toEqual([]);
    expect(() => readFileSync(join(target, "settings.yaml"), "utf8")).toThrow();
  });
});
