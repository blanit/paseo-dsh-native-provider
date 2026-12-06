import { execCommand } from "@getpaseo/plugin/server";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  DSH_BRIDGE_COMMAND,
  DSH_MIN_VERSION,
  dshRuntimeInspect,
  isSupportedDshVersion,
} from "../shared/dsh-runtime.js";

type DshRuntime = RpcOutput<typeof dshRuntimeInspect>;

export interface ProbeDshRuntimeOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Probe the same `dsh` command used for headless sessions. */
export async function probeDshRuntime(
  options: ProbeDshRuntimeOptions = {},
): Promise<DshRuntime> {
  const command = options.command ?? DSH_BRIDGE_COMMAND[0];
  try {
    const { stdout } = await execCommand(command, ["--version"], {
      ...(options.env === undefined ? {} : { env: options.env }),
      timeout: options.timeoutMs ?? 15_000,
    });
    const version = stdout.trim().split(/\r?\n/, 1)[0] || null;
    if (version === null) {
      return {
        command,
        version,
        supported: false,
        minimum: DSH_MIN_VERSION,
        error: "The dsh command did not report a version.",
      };
    }
    if (!isSupportedDshVersion(version)) {
      return {
        command,
        version,
        supported: false,
        minimum: DSH_MIN_VERSION,
        error: `DSH ${version} is older than the supported minimum ${DSH_MIN_VERSION}.`,
      };
    }
    return {
      command,
      version,
      supported: true,
      minimum: DSH_MIN_VERSION,
      error: null,
    };
  } catch (caught) {
    return {
      command,
      version: null,
      supported: false,
      minimum: DSH_MIN_VERSION,
      error: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

export function registerDshRuntimeHandlers(server: {
  handle: (contract: any, handler: (input: any) => any) => void;
}): void {
  server.handle(dshRuntimeInspect, () => probeDshRuntime());
}
