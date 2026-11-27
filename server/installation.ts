import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderInstallation } from "@getpaseo/plugin/server/provider";

const DSH_DOCS_URL = "https://github.com/deepseek-ai/deepseek-harness";

export const dshInstallation: ProviderInstallation = {
  installUrl: DSH_DOCS_URL,
  updateUrl: DSH_DOCS_URL,
  async inspect({ launch, signal }) {
    if (!launch?.resolved) return { status: "not_installed" };
    try {
      const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
        env: launch.env,
        timeout: 15_000,
        signal,
      });
      const version = stdout.trim().split(/\r?\n/, 1)[0];
      return version ? { status: "installed", version } : { status: "installed" };
    } catch {
      return { status: "not_installed" };
    }
  },
  async checkForUpdates() {
    return {
      status: "unknown",
      message: "Update DeepSeek Harness with its installer or npm package.",
    };
  },
};
