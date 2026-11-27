# Paseo DeepSeek Harness provider

Paseo server-only provider plugin for `dsh --profile acp`. It owns the DSH ACP
transport, config normalization, and tool-card mapping. It does not own DSH
models, credentials, permissions, sandbox policy, or session storage.

Requires Paseo 0.16.2+ and a DSH build with the `acp` profile (0.2.2+).

## Entry Points

- `index.server.ts`: registers `deepseek-harness-native` with the daemon.
- `server/provider.ts`: provider identity, command, installation, and status metadata.
- `server/acp-connector.ts`: per-connection ACP relay for DSH/Paseo mismatches.
- `server/transformers.ts`: maps DSH `kind: "other"` tool calls to Paseo cards.
- `server/installation.ts`: `dsh --version` probe and update guidance.
- `OVERVIEW.md`: user-facing plugin listing text.

## Invariants & Gotchas

- DSH supports `session/resume`, not `session/load`. The connector advertises
  `loadSession` and translates; removing it disables persistence on Paseo 0.16.
- DSH returns an empty `reasoning_effort` for provider default; Paseo requires
  non-empty ids. The connector maps it to `provider-default` and back.
- Paseo 0.17.4 still only enables plugin ACP persistence for `loadSession`. When
  Paseo accepts `sessionCapabilities.resume`, the connector's load translation
  can be removed.
- DSH ignores Paseo's `_meta._paseo.systemPrompt`; use the DSH profile or workspace
  `AGENTS.md`.
- DSH ACP exposes no modes, commands, plans, todos, or terminal views.
- `session/resume` restores model context but does not replay history.
- Catalog discovery creates a persisted DSH session; DSH close does not delete it.
- One DSH process runs per Paseo agent.

## Development

`npm run typecheck` and `npm test`. Install the directory with `paseo plugin
install <path>`, then `paseo plugin reload deepseek-harness-native` after source
edits. Config changes under `~/.paseo/config.json` need `paseo reload`.
