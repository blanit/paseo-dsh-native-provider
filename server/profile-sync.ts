import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defaultIsolatedDshHome } from "./bridge/home.js";
import {
  applyProfileSync,
  inspectProfileSync,
  SYNC_FILES,
  type SyncFile,
} from "../shared/profile-sync.js";

interface ProfilePaths {
  sourceHome: string;
  sourceProfile: string;
  targetHome: string;
  targetProfile: string;
}

function paths(sourceProfile: string): ProfilePaths {
  const sourceHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return {
    sourceHome,
    sourceProfile,
    targetHome: process.env.DSH_PASEO_HOME?.trim() || defaultIsolatedDshHome(),
    targetProfile: "paseo-bridge",
  };
}

function profileDir(home: string, profile: string): string {
  return join(home, "profiles", profile);
}

function readPackage(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

function bundleNames(pkg: Record<string, any>): string[] {
  return Array.isArray(pkg.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : [];
}

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function differs(source: string, target: string): boolean {
  return !existsSync(target) || digest(source) !== digest(target);
}

function inspectPaths(locations: ProfilePaths): RpcOutput<typeof inspectProfileSync> {
  const sourcePackagePath = join(profileDir(locations.sourceHome, locations.sourceProfile), "package.json");
  const targetPackagePath = join(profileDir(locations.targetHome, locations.targetProfile), "package.json");
  if (!existsSync(sourcePackagePath)) throw new Error(`source profile not found: ${sourcePackagePath}`);
  if (!existsSync(targetPackagePath)) throw new Error(`target profile not found: ${targetPackagePath}`);
  const sourcePackage = readPackage(sourcePackagePath);
  const targetPackage = readPackage(targetPackagePath);
  const sourceSettings = join(locations.sourceHome, "settings.yaml");
  const targetSettings = join(locations.targetHome, "settings.yaml");
  const settingsExists = existsSync(sourceSettings);
  return {
    ...locations,
    sourceBundles: bundleNames(sourcePackage),
    targetBundles: bundleNames(targetPackage),
    files: SYNC_FILES.map((name) => {
      const sourcePath = join(locations.sourceHome, name);
      const targetPath = join(locations.targetHome, name);
      const sourceExists = existsSync(sourcePath);
      return {
        name,
        sourceExists,
        targetExists: existsSync(targetPath),
        differs: sourceExists && differs(sourcePath, targetPath),
      };
    }),
    settingsExists,
    settingsDiffers: settingsExists && differs(sourceSettings, targetSettings),
  };
}

export function inspectProfileSyncHandler(
  input: RpcInput<typeof inspectProfileSync>,
): RpcOutput<typeof inspectProfileSync> {
  return inspectPaths(paths(input.sourceProfile));
}

export function applyProfileSyncHandler(
  input: RpcInput<typeof applyProfileSync>,
): RpcOutput<typeof applyProfileSync> {
  const locations = paths(input.sourceProfile);
  const inspected = inspectPaths(locations);
  const sourceProfileDir = profileDir(locations.sourceHome, locations.sourceProfile);
  const targetProfileDir = profileDir(locations.targetHome, locations.targetProfile);
  const sourcePackage = readPackage(join(sourceProfileDir, "package.json"));
  const targetPackage = readPackage(join(targetProfileDir, "package.json"));
  const sourceBundles = new Set(inspected.sourceBundles);
  const targetBundles = [...inspected.targetBundles];
  const plan: string[] = [];

  for (const bundle of input.addBundles) {
    if (!sourceBundles.has(bundle)) throw new Error(`source profile does not declare bundle: ${bundle}`);
    if (targetBundles.includes(bundle)) continue;
    targetBundles.push(bundle);
    plan.push(`add bundle ${bundle}`);
    const sourceDependency = sourcePackage.dependencies?.[bundle];
    if (sourceDependency !== undefined) {
      targetPackage.dependencies ??= {};
      if (targetPackage.dependencies[bundle] === undefined) {
        targetPackage.dependencies[bundle] = sourceDependency;
        plan.push(`add dependency ${bundle}@${sourceDependency}`);
      }
    }
    const sourcePackageDir = join(sourceProfileDir, "node_modules", ...bundle.split("/"));
    const targetPackageDir = join(targetProfileDir, "node_modules", ...bundle.split("/"));
    if (existsSync(sourcePackageDir) && !existsSync(targetPackageDir)) {
      plan.push(`link package ${bundle}`);
    }
  }

  for (const bundle of input.removeBundles) {
    const index = targetBundles.indexOf(bundle);
    if (index === -1) continue;
    targetBundles.splice(index, 1);
    plan.push(`remove bundle ${bundle}`);
  }

  if (input.syncSettings) {
    const sourceSettings = join(locations.sourceHome, "settings.yaml");
    if (!existsSync(sourceSettings)) throw new Error(`source settings not found: ${sourceSettings}`);
    plan.push(`copy settings.yaml`);
  }
  for (const name of input.files) {
    if (!existsSync(join(locations.sourceHome, name))) throw new Error(`source file not found: ${name}`);
    plan.push(`copy ${name}`);
  }

  targetPackage.dsh ??= {};
  targetPackage.dsh.profile ??= {};
  targetPackage.dsh.profile.bundles = targetBundles;
  mkdirSync(targetProfileDir, { recursive: true });
  writeFileSync(join(targetProfileDir, "package.json"), `${JSON.stringify(targetPackage, null, 2)}\n`);

  if (input.syncSettings) {
    copyFileSync(join(locations.sourceHome, "settings.yaml"), join(locations.targetHome, "settings.yaml"));
  }
  for (const name of input.files) {
    copyFileSync(join(locations.sourceHome, name), join(locations.targetHome, name));
  }
  for (const bundle of input.addBundles) {
    if (!targetBundles.includes(bundle)) continue;
    const sourcePackageDir = join(sourceProfileDir, "node_modules", ...bundle.split("/"));
    const targetPackageDir = join(targetProfileDir, "node_modules", ...bundle.split("/"));
    if (!existsSync(sourcePackageDir) || existsSync(targetPackageDir)) continue;
    mkdirSync(dirname(targetPackageDir), { recursive: true });
    symlinkSync(sourcePackageDir, targetPackageDir, process.platform === "win32" ? "junction" : "dir");
  }
  return { plan };
}

export function registerProfileSyncHandlers(server: {
  handle: (contract: any, handler: (input: any) => any) => void;
}): void {
  server.handle(inspectProfileSync, (input: RpcInput<typeof inspectProfileSync>) =>
    inspectProfileSyncHandler(input),
  );
  server.handle(applyProfileSync, (input: RpcInput<typeof applyProfileSync>) =>
    applyProfileSyncHandler(input),
  );
}
