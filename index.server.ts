import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createBridgeDshProvider } from "./server/bridge/provider.js";
import { defaultIsolatedDshHome } from "./server/bridge/home.js";
import { registerProfileSyncHandlers } from "./server/profile-sync.js";

/**
 * Registers the native DSH bridge provider (bridge protocol v1).
 * The ACP fallback was removed after the direct path passed real Paseo checks.
 */
export default function contribute(server: PluginServerContext) {
  registerProfileSyncHandlers(server);
  server.registerProvider(
    createBridgeDshProvider({
      dshHome: process.env.DSH_PASEO_HOME?.trim() || defaultIsolatedDshHome(),
    }),
  );
  return () => {};
}
