#!/usr/bin/env node
/**
 * Copy selected settings, credential files, and plugin bundles from one DSH
 * profile into the isolated paseo-bridge profile.
 *
 * The default is a dry run. Pass `--apply` to write the target profile.
 *
 * Usage:
 *   node scripts/sync-profile.mjs [options]
 *
 * Options:
 *   --from-home <dir>        Source DSH home (default: DSH_HOME or ~/.dsh)
 *   --from-profile <name>    Source profile (default: desktop)
 *   --to-home <dir>          Target DSH home (default: ~/.dsh-paseo-bridge)
 *   --to-profile <name>      Target profile (default: paseo-bridge)
 *   --settings               Copy settings.yaml for the next profile boot to import
 *   --file <name>            Copy one home-level file (repeatable)
 *   --bundle <name>          Add one source profile bundle to the target (repeatable)
 *   --remove-bundle <name>   Remove one bundle from the target (repeatable)
 *   --apply                  Write changes; without it, only print the plan
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: node scripts/sync-profile.mjs [options]

Copy selected settings, credential files, and plugin bundles from one DSH profile
into the isolated paseo-bridge profile. The default is a dry run.

Options:
  --from-home <dir>        Source DSH home (default: DSH_HOME or ~/.dsh)
  --from-profile <name>    Source profile (default: desktop)
  --to-home <dir>          Target DSH home (default: ~/.dsh-paseo-bridge)
  --to-profile <name>      Target profile (default: paseo-bridge)
  --settings               Copy settings.yaml for the next profile boot to import
  --file <name>            Copy one home-level file (repeatable)
  --bundle <name>          Add one source profile bundle to the target (repeatable)
  --remove-bundle <name>   Remove one bundle from the target (repeatable)
  --apply                  Write changes; without it, only print the plan`);
  process.exit(0);
}

function valueOf(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}

function valuesOf(name) {
  const values = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== `--${name}`) continue;
    const value = process.argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} requires a value`);
    values.push(value);
  }
  return values;
}

const apply = process.argv.includes("--apply");
const fromHome = resolve(valueOf("from-home", process.env.DSH_HOME ?? join(homedir(), ".dsh")));
const fromProfileName = valueOf("from-profile", "desktop");
const toHome = resolve(valueOf("to-home", join(homedir(), ".dsh-paseo-bridge")));
const toProfileName = valueOf("to-profile", "paseo-bridge");
const requestedBundles = valuesOf("bundle");
const removedBundles = valuesOf("remove-bundle");
const requestedFiles = valuesOf("file");
const syncSettings = process.argv.includes("--settings");

const sourceProfile = join(fromHome, "profiles", fromProfileName);
const targetProfile = join(toHome, "profiles", toProfileName);
const sourcePackagePath = join(sourceProfile, "package.json");
const targetPackagePath = join(targetProfile, "package.json");

if (!existsSync(sourcePackagePath)) throw new Error(`source profile not found: ${sourcePackagePath}`);
if (!existsSync(targetPackagePath)) throw new Error(`target profile not found: ${targetPackagePath}`);

const sourcePackage = JSON.parse(readFileSync(sourcePackagePath, "utf8"));
const targetPackage = JSON.parse(readFileSync(targetPackagePath, "utf8"));
const sourceBundles = new Set(sourcePackage.dsh?.profile?.bundles ?? []);
const targetBundles = [...(targetPackage.dsh?.profile?.bundles ?? [])];
const plan = [];

for (const bundle of requestedBundles) {
  if (!sourceBundles.has(bundle)) {
    throw new Error(`source profile ${fromProfileName} does not declare bundle: ${bundle}`);
  }
  if (!targetBundles.includes(bundle)) {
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
    const sourcePackageDir = join(sourceProfile, "node_modules", ...bundle.split("/"));
    const targetPackageDir = join(targetProfile, "node_modules", ...bundle.split("/"));
    if (existsSync(sourcePackageDir) && !existsSync(targetPackageDir)) {
      plan.push(`link package ${bundle}`);
    }
  }
}

for (const bundle of removedBundles) {
  const index = targetBundles.indexOf(bundle);
  if (index === -1) continue;
  targetBundles.splice(index, 1);
  plan.push(`remove bundle ${bundle}`);
}

targetPackage.dsh ??= {};
targetPackage.dsh.profile ??= {};
targetPackage.dsh.profile.bundles = targetBundles;

if (syncSettings) {
  const sourceSettings = join(fromHome, "settings.yaml");
  if (!existsSync(sourceSettings)) throw new Error(`source settings not found: ${sourceSettings}`);
  plan.push(`copy ${sourceSettings} -> ${join(toHome, "settings.yaml")}`);
}

for (const name of requestedFiles) {
  if (name.includes("/") || name.includes("\\") || name === "..") {
    throw new Error(`--file must be a home-level file name: ${name}`);
  }
  const sourceFile = join(fromHome, name);
  if (!existsSync(sourceFile)) throw new Error(`source file not found: ${sourceFile}`);
  plan.push(`copy ${sourceFile} -> ${join(toHome, name)}`);
}

if (plan.length === 0) {
  console.log("Nothing to sync.");
  process.exit(0);
}

console.log(`Profile sync ${apply ? "apply" : "dry run"}`);
console.log(`  source: ${fromHome} (${fromProfileName})`);
console.log(`  target: ${toHome} (${toProfileName})`);
for (const line of plan) console.log(`  - ${line}`);

if (!apply) {
  console.log("No files changed. Re-run with --apply to write.");
  process.exit(0);
}

mkdirSync(dirname(targetPackagePath), { recursive: true });
writeFileSync(targetPackagePath, `${JSON.stringify(targetPackage, null, 2)}\n`);

if (syncSettings) {
  copyFileSync(join(fromHome, "settings.yaml"), join(toHome, "settings.yaml"));
}
for (const name of requestedFiles) {
  copyFileSync(join(fromHome, name), join(toHome, name));
}
for (const bundle of requestedBundles) {
  if (!targetBundles.includes(bundle)) continue;
  const sourcePackageDir = join(sourceProfile, "node_modules", ...bundle.split("/"));
  const targetPackageDir = join(targetProfile, "node_modules", ...bundle.split("/"));
  if (!existsSync(sourcePackageDir) || existsSync(targetPackageDir)) continue;
  mkdirSync(dirname(targetPackageDir), { recursive: true });
  symlinkSync(sourcePackageDir, targetPackageDir, process.platform === "win32" ? "junction" : "dir");
}

console.log("Sync complete. Reload the bridge or start a new session to apply it.");
