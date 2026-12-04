#!/usr/bin/env node
/**
 * Create (or refresh) the `paseo-bridge` DSH profile in one Harness home.
 *
 * The profile is a normal DSH profile directory: a `package.json` naming the
 * bundles, an empty `cordis.patch.yml` user layer, and a `node_modules` link to
 * this repository. It never touches any other profile, the home-level patch, or
 * `settings.yaml`; an existing profile is reported and left alone unless
 * `--force` is passed, and even then only this profile's two files are rewritten.
 *
 * Usage:
 *   node scripts/install-profile.mjs [--dsh-home <dir>] [--name <profile>] [--force]
 */

import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'dsh-paseo-bridge';
const BASE_BUNDLE = '@deepseek-ai/dsh-base';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Read one `--flag value` pair. */
function flag(argv, name, fallback) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} requires a value`);
  return value;
}

const argv = process.argv.slice(2);
const force = argv.includes('--force');
const home = resolve(flag(argv, 'dsh-home', process.env.DSH_HOME ?? join(homedir(), '.dsh')));
const profileName = flag(argv, 'name', 'paseo-bridge');
const profileDir = join(home, 'profiles', profileName);
const linkPath = join(profileDir, 'node_modules', PACKAGE_NAME);

if (!existsSync(join(repoRoot, 'lib', 'index.js'))) {
  throw new Error(`${repoRoot} is not built: run "npm run build" first`);
}

const packageJson = join(profileDir, 'package.json');
if (existsSync(packageJson) && !force) {
  console.log(`profile already exists at ${profileDir}; pass --force to refresh it`);
  process.exit(0);
}

mkdirSync(join(profileDir, 'node_modules'), { recursive: true });
mkdirSync(join(home, 'profiles'), { recursive: true });

writeFileSync(
  packageJson,
  `${JSON.stringify(
    {
      name: `dsh-profile-${profileName}`,
      private: true,
      dependencies: { [PACKAGE_NAME]: `link:${repoRoot}` },
      dsh: { profile: { bundles: [BASE_BUNDLE, PACKAGE_NAME] } },
    },
    undefined,
    2,
  )}\n`,
);
writeFileSync(join(profileDir, 'cordis.patch.yml'), '# Profile-local patch layer; the composition lives in the bundles.\n[]\n');
writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages: []\n');

if (existsSync(linkPath)) {
  // A refresh replaces the link; it never deletes the linked repository.
  if (!force) throw new Error(`${linkPath} already exists; pass --force to replace it`);
  unlinkSync(linkPath);
}
symlinkSync(repoRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

console.log(`profile ${profileName} ready at ${profileDir}`);
console.log(`package ${PACKAGE_NAME} linked from ${repoRoot}`);
console.log(`boot it with: DSH_HOME=${home} dsh --profile ${profileName}`);
