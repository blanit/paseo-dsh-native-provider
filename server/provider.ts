// ACP fallback. index.server.ts registers the native bridge provider from
// ./bridge/provider.ts; this module stays available until the bridge path has
// passed real integration and is deliberately not deleted in this pass.
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { createDshConnector } from "./acp-connector.js";
import { dshInstallation } from "./installation.js";
import { dshToolCallTransformer } from "./transformers.js";

const DSH_DOCS_URL = "https://github.com/deepseek-ai/deepseek-harness";
const DSH_COMMAND = ["dsh", "--profile", "acp"] as const;
const DSH_ACP_OPTIONS = {
  // The ACP profile loads DSH adapters, credentials, and the model catalog on first use.
  startupTimeoutMs: 60_000,
} as const;
const DSH_TRANSFORMERS = [dshToolCallTransformer] as const;

export function createDshProvider(): ProviderRegistration {
  const base = runAcpProvider({
    id: "deepseek-harness-native",
    label: "DeepSeek Harness",
    description: "DeepSeek Harness through its first-party ACP profile",
    icon: "icon.svg",
    command: DSH_COMMAND,
    acpOptions: DSH_ACP_OPTIONS,
    transformers: DSH_TRANSFORMERS,
  });

  return {
    ...base,
    async connect(request) {
      // The connector keeps the resolved command and environment of this
      // connection, which the plain ACP command path does not expose to it.
      return await runAcpProvider({
        id: "deepseek-harness-native",
        label: "DeepSeek Harness",
        description: "DeepSeek Harness through its first-party ACP profile",
        icon: "icon.svg",
        connector: createDshConnector(request.launch),
        acpOptions: DSH_ACP_OPTIONS,
        transformers: DSH_TRANSFORMERS,
      }).connect(request);
    },
    docsUrl: DSH_DOCS_URL,
    installation: dshInstallation,
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "No dsh command is configured" };
      }
      return {
        available: true,
        diagnostic: [
          `Command: ${launch.command}`,
          "Profile: acp",
          `DSH_HOME: ${launch.env.DSH_HOME ?? "(default)"}`,
        ].join("\n"),
      };
    },
  };
}
