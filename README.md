# Paseo DeepSeek Harness provider

Paseo server-only provider plugin for DSH's native bridge profile. Each Paseo
agent session owns one `dsh --profile paseo-bridge` child speaking bridge
protocol v1: JSON-RPC 2.0, one object per line over stdio. Models, credentials,
MCP servers, sandbox policy, and session storage stay in DSH.

Requires Paseo 0.17.4+ and a DSH build that provides `paseo-bridge`.

## Entry Points

- `index.server.ts`: registers `deepseek-harness-native` with the direct provider.
- `server/bridge/provider.ts`: `ProviderRegistration` and `ProviderConnection`.
- `server/bridge/client.ts`: child lifecycle, NDJSON framing, request correlation,
  timeouts, stderr diagnostics, and child-exit cleanup.
- `server/bridge/mapper.ts` / `protocol.ts`: event mapping and wire types.
- `test/mock-bridge.mjs`: protocol v1 mock used by the unit tests.
- `server/provider.ts`, `server/acp-connector.ts`: ACP fallback, not registered.

## Invariants & Gotchas

- One bridge child per open session. `catalog` and `session/list` use short-lived
  children; `session.close` and connection close terminate the session child.
- stdout is protocol only. stderr and framing diagnostics feed `runtime_failed`.
- The bridge publishes `session.prompt_result` at turn end. The provider publishes
  the admission result on `session.turn started`, then drops the duplicate, and
  synthesizes a failed result only when the bridge dies or a request fails.
- `session.config` events during open/configure are suppressed; the request
  response snapshot is authoritative. Later unsolicited changes are forwarded.
- `permission.request` maps to Paseo's permission surface; `question.request` maps
  to kind `question` and its response goes back as `question/respond`.
- `session/list` is optional: without bridge support the provider returns `[]`.
- Resume resends the open context (system prompt, MCP, tool policy, title, model,
  mode, thinking option, provider options); transcript replay/archive/revert are
  unsupported.
- Unsupported features are not advertised per session: Paseo capabilities are
  intersected with the bridge's feature names (`image-input`, `commands`,
  `prompt.steer`, `persistence`, `session/list`, ...).
- A persisted bridge id may differ from Paseo's boundary id after a reopen. The
  provider keeps the bridge id on the wire, translates event session ids, and
  keeps the persisted id for the next resume.

## Development

`npm run typecheck` and `npm test`. Tests spawn `test/mock-bridge.mjs` with the
current Node executable; no DSH install or Paseo reload is needed.

Integration (later): install the bridge in an isolated `DSH_HOME`, then run
`paseo plugin install <this-directory>`, reload, and prompt.
Pending verification: `TODO.md`.
