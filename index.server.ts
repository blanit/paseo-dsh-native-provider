import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createBridgeDshProvider } from "./server/bridge/provider.js";

/**
 * Registers the native DSH bridge provider (bridge protocol v1).
 * The ACP implementation in `server/provider.ts` stays as a fallback for
 * hosts that cannot reach a `paseo-bridge` profile yet.
 */
export default function contribute(server: PluginServerContext) {
  server.registerProvider(createBridgeDshProvider());
  return () => {};
}
