import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Directories shared with the user's DSH home so sessions and profiles keep working. */
const LINKED_DIRECTORIES = ["profiles", "sessions", "attachments", "storages"] as const;

/** Small home-level files the bridge needs without its own settings import. */
const COPIED_FILES = [
  ".env",
  ".credentials.yaml",
  ".anonymous-user-id",
  "AGENTS.md",
  "cordis.patch.yml",
] as const;

/** Default bridge-only DSH home. Sibling of `~/.dsh`, never the user's home. */
export function defaultIsolatedDshHome(): string {
  return join(homedir(), ".dsh-paseo-bridge");
}

/**
 * Prepare a bridge-only DSH home. Profiles and sessions are linked so existing
 * Paseo agents keep resuming, while `settings.yaml` stays out: booting this home
 * cannot rename or rewrite the user's home-level settings.
 */
export function prepareIsolatedDshHome(sourceHome: string, targetHome: string): string {
  const source = resolve(sourceHome);
  const target = resolve(targetHome);
  if (source === target) return target;

  mkdirSync(target, { recursive: true });
  for (const name of LINKED_DIRECTORIES) {
    const from = join(source, name);
    const to = join(target, name);
    if (existsSync(to)) continue;
    if (existsSync(from) && lstatSync(from).isDirectory()) {
      symlinkSync(from, to, process.platform === "win32" ? "junction" : "dir");
      continue;
    }
    mkdirSync(to, { recursive: true });
  }
  for (const name of COPIED_FILES) {
    const from = join(source, name);
    const to = join(target, name);
    if (!existsSync(to) && existsSync(from)) copyFileSync(from, to);
  }
  return target;
}
