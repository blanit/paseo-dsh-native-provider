import type { PaseoApi } from "@getpaseo/client";

/**
 * Provider ids this plugin serves. Paseo uses the runtime id as the legacy
 * provider id, so the ACP fallback in `./provider.ts` also belongs here.
 */
export const DSH_PROVIDER_IDS: readonly string[] = [
  "deepseek-harness-native",
  "deepseek-harness",
];

/**
 * A client slash command never reaches the agent as a prompt. It sends the
 * native line (`/permission`, `/compact args`) so DSH's command registry runs
 * it against the live session instead of the model receiving it as text.
 */
export function sendNativeCommand(
  paseo: Pick<PaseoApi, "agents">,
  agentId: string,
  args: string,
  command: string,
): void {
  const line = args.trim().length > 0 ? `/${command} ${args.trim()}` : `/${command}`;
  void paseo.agents.ref(agentId).send(line);
}

/** True when the agent runs on this plugin's provider, so a DSH line makes sense. */
export function isDshProvider(provider: string | null): boolean {
  return provider !== null && DSH_PROVIDER_IDS.includes(provider);
}
