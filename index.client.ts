import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginAgentCommandContext,
  PluginClientContext,
  PluginClientSlashCommandContribution,
} from "@getpaseo/plugin/client";

/** Provider ids this plugin serves. Kept client-side so the bundle stays server-free. */
const DSH_PROVIDER_IDS: readonly string[] = ["deepseek-harness-native", "deepseek-harness"];

function isDshProvider(provider: string | null): boolean {
  return provider !== null && DSH_PROVIDER_IDS.includes(provider);
}

function sendNativeCommand(
  paseo: Pick<PaseoApi, "agents">,
  agentId: string,
  args: string,
  command: string,
): void {
  const line = args.trim().length > 0 ? `/${command} ${args.trim()}` : `/${command}`;
  void paseo.agents.ref(agentId).send(line);
}

/**
 * Native DSH commands as Paseo client slash commands. A client command never
 * reaches the agent, so each one re-sends the DSH line; the bridge runs the
 * command registry and the agent timeline shows the notification result.
 * Paseo's own settings own mode and thinking, so they are not duplicated here.
 */
const nativeCommands: readonly {
  name: string;
  description: string;
  argumentHint: string;
  command: string;
}[] = [
  {
    name: "permission",
    description: "Show or set the DSH permission preset",
    argumentHint: "[preset]",
    command: "permission",
  },
  {
    name: "compact",
    description: "Compact the DSH conversation",
    argumentHint: "[instructions]",
    command: "compact",
  },
  {
    name: "goal",
    description: "Show, set, or clear the DSH goal",
    argumentHint: "[text]",
    command: "goal",
  },
  {
    name: "feedback",
    description: "Send DSH feedback",
    argumentHint: "[text]",
    command: "feedback",
  },
];

function nativeCommandContribution(
  command: string,
  name: string,
  description: string,
  argumentHint: string,
): PluginClientSlashCommandContribution {
  return {
    name,
    description,
    argumentHint,
    context: "agent",
    onSubmit(context: PluginAgentCommandContext & { args: string }) {
      if (!isDshProvider(context.agent.provider)) return;
      sendNativeCommand(context.paseo, context.agent.id, context.args, command);
    },
  };
}

export default function contribute(client: PluginClientContext) {
  const removers = nativeCommands.map((entry) =>
    client.addSlashCommand(
      nativeCommandContribution(entry.command, entry.name, entry.description, entry.argumentHint),
    ),
  );
  return () => {
    for (const remove of removers) remove();
  };
}
