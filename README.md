# Paseo DeepSeek Harness provider

Paseo server-only provider plugin for DSH's native bridge profile. Each Paseo
agent session owns one `dsh --profile paseo-bridge` child speaking bridge
protocol v1: JSON-RPC 2.0, one object per line over stdio. Models, credentials,
MCP servers, sandbox policy, and session storage stay in DSH.

Requires Paseo 0.17.4+ and a DSH build that provides `paseo-bridge`.

This repository is the monorepo for the Paseo provider and its DSH-side bridge. The
provider package lives at the repository root; the bridge package lives in
[`bridge/`](bridge/README.md).

## Entry Points

- `index.server.ts`: registers `deepseek-harness-native` with the direct provider and its
  bridge-only DSH home.
- `server/bridge/provider.ts`: `ProviderRegistration` and `ProviderConnection`.
- `server/bridge/client.ts`: child lifecycle, NDJSON framing, request correlation,
  timeouts, stderr diagnostics, and child-exit cleanup.
- `server/bridge/mapper.ts` / `protocol.ts`: event mapping and wire types.
- `bridge/`: DSH-side Cordis plugin and `paseo-bridge` profile bundle.
- `test/mock-bridge.mjs`: protocol v1 mock used by the unit tests.

## DSH home

By default the provider boots DSH with `DSH_HOME=~/.dsh-paseo-bridge`, not the user's
`~/.dsh`. The bridge home links `profiles`, `sessions`, `attachments`, and `storages` back
to the source home, and copies `.env` / `.credentials.yaml`, but deliberately omits
`settings.yaml`. This keeps DSH's settings import from renaming the user's settings file
while preserving existing profiles and resumable sessions. Override the target with
`DSH_PASEO_HOME`. The bridge protocol never reads or forwards these credentials; the DSH
child reads them locally. The isolated home therefore contains a second local copy of the
credential files, and session logs can contain whatever the agent reads or writes.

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
  mode, thinking option, provider options) and the bridge replays its committed timeline.
  The replay includes a "History restored." notification because Paseo only primes provider
  history when notifications are present; without replay, Reload agent loses visible
  history. Archive/revert remain unsupported.
- A fresh catalog may be empty while the profile settles; the provider retries an empty
  catalog for up to 10 seconds.
- Unsupported features are not advertised per session: Paseo capabilities are
  intersected with the bridge's feature names (`image-input`, `commands`,
  `prompt.steer`, `persistence`, `session/list`, ...).
- A persisted bridge id may differ from Paseo's boundary id after a reopen. The
  provider keeps the bridge id on the wire, translates event session ids, and
  keeps the persisted id for the next resume.

## Development

`npm run typecheck` and `npm test`. Tests spawn `test/mock-bridge.mjs` with the
current Node executable; no DSH install or Paseo reload is needed.

Integration: install the bridge package into the DSH home, then install this repository
root as the Paseo plugin, reload, and prompt.

Bridge setup:

```sh
cd bridge
npm install
npm run build
npm run install-profile -- --dsh-home ~/.dsh
```

Profile sync: use **Settings → Plugins → DeepSeek Harness → cog** or the sidebar
**DSH sync** item, or from the bridge repository run `npm run sync-profile -- --help`.
The UI compares the isolated home with the selected profile and shows only meaningful
differences: changed `settings.yaml` / home files, source-only bundles, and bridge-only
bundles. The CLI exposes the same copy operations.
Verification notes: `TODO.md`.
