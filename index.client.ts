import { createElement } from "react";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ProfileSyncScreen, ProfileSyncSettings } from "./client/profile-sync.js";

function ProfileSyncItem({ openScreen }: PluginSidebarItemProps) {
  return createElement(SidebarRow, {
    icon: "RefreshCw",
    label: "DSH sync",
    onPress: () => openScreen({ screenId: "profile-sync-view" }),
  });
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addScreen({
      id: "profile-sync-view",
      title: "DSH profile sync",
      Component: ProfileSyncScreen,
    }),
    client.addSettingsScreen({
      id: "profile-sync",
      title: "DSH profile sync",
      icon: "RefreshCw",
      Component: ProfileSyncSettings,
    }),
    client.addSidebarFooterItem({
      id: "profile-sync",
      title: "DSH sync",
      Component: ProfileSyncItem,
    }),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}
