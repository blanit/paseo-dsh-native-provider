import { createElement } from "react";
import type {
  PluginAgentCommandContext,
  PluginClientContext,
  PluginClientSlashCommandContribution,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ProfileSyncScreen, ProfileSyncSettings } from "./client/profile-sync.js";

const DSH_PROVIDER_IDS: readonly string[] = ["deepseek-harness-native", "deepseek-harness"];

function isDshProvider(provider: string | null): boolean {
  return provider !== null && DSH_PROVIDER_IDS.includes(provider);
}

function sendNativeCommand(
  paseo: Pick<import("@getpaseo/client").PaseoApi, "agents">,
  agentId: string,
  args: string,
  command: string,
): void {
  const line = args.trim().length > 0 ? `/${command} ${args.trim()}` : `/${command}`;
  void paseo.agents.ref(agentId).send(line);
}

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

function ProfileSyncItem({ openScreen }: PluginSidebarItemProps) {
  return createElement(SidebarRow, {
    icon: "RefreshCw",
    label: "DSH sync",
    onPress: () => openScreen({ screenId: "profile-sync-view" }),
  });
}

export default function contribute(client: PluginClientContext) {
  const removers = nativeCommands.map((entry) =>
    client.addSlashCommand(
      nativeCommandContribution(entry.command, entry.name, entry.description, entry.argumentHint),
    ),
  );
  removers.push(
    client.addScreen({
      id: "profile-sync-view",
      title: "DSH profile sync",
      Component: ProfileSyncScreen,
    }),
  );
  removers.push(
    client.addSettingsScreen({
      id: "profile-sync",
      title: "DSH profile sync",
      icon: "RefreshCw",
      Component: ProfileSyncSettings,
    }),
  );
  removers.push(
    client.addSidebarFooterItem({
      id: "profile-sync",
      title: "DSH sync",
      Component: ProfileSyncItem,
    }),
  );
  return () => {
    for (const remove of removers) remove();
  };
}
