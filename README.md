# DeepSeek Harness for Paseo

Run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) as a native
provider in [Paseo](https://github.com/getpaseo/paseo). This plugin connects Paseo to DSH's
native stdio JSON-RPC bridge (`paseo-bridge`) instead of translating through ACP, preserving DSH's
own sessions, models, reasoning levels, permission modes, tools, and MCP handling.

![DeepSeek Harness provider, model, reasoning, and Auto review controls in Paseo](assets/provider-picker.png)

## Architecture

```text
Paseo daemon
  └─ deepseek-harness-native (root plugin)
       └─ dsh --profile paseo-bridge
            └─ dsh-paseo-bridge (bridge/ Cordis plugin)
```

- **Root package** (`index.server.ts`, `index.client.ts`, `server/`, `client/`): Registers the
  `deepseek-harness-native` provider, manages per-session DSH child processes, maps bridge events
  to Paseo timeline items, and provides the **DSH profile sync** UI.
- **[`bridge/`](bridge/README.md)**: DSH-side Cordis plugin (`dsh-paseo-bridge`) and
  `paseo-bridge` profile bundle serving bridge protocol v1 over stdio JSON-RPC.

## Features

- Native DSH models, reasoning levels (`thinkingOptions`), and permission modes (including the
  experimental `auto` review preset).
- Native tool cards (`shell`, `read`, `write`, `edit`, `grep`, `glob`, `web_search`, `fetch`),
  approvals, todos, and interactive user questions.
- Session persistence, resume, and committed timeline replay.
- Prompt image attachments for image-capable DSH routes (`png`, `jpeg`, `webp`, `gif`).
- Native DSH slash commands exposed by the active profile (such as `/permission` and `/compact`),
  forwarded directly to DSH's command registry.
- Per-session scoped MCP server declarations (`stdio` and `http`/`sse`).
- Built-in **DSH profile sync** UI and CLI for syncing `settings.yaml`, credentials, and optional
  bundles into the isolated bridge home.
- **DSH runtime status** in the sync settings, including the resolved command, version, and minimum
  compatibility check.

### Native bridge vs. ACP

| Capability | ACP (`dsh --profile acp`) | Native bridge (`paseo-bridge`) |
| --- | --- | --- |
| Transport | ACP relay + shims | Direct stdio JSON-RPC v1 |
| Models & reasoning levels | ✓ (sentinel shim) | ✓ |
| Tool cards | ✓ (kind transformer) | ✓ |
| Permission modes (`auto` review) | ✗ | ✓ |
| Native slash commands | ✗ | ✓ |
| Todos & user questions | ✗ | ✓ |
| Paseo `systemPrompt` | ✗ (ignored) | ✓ |
| Session resume | ✓ (context only) | ✓ (context + timeline replay) |
| Session listing (`session/list`) | ✗ | ✓ |
| Clean catalog discovery | ✗ (creates DSH session) | ✓ |
| Isolated home & profile sync UI | ✗ | ✓ |

## Requirements

- **Paseo** `0.17.4` or newer (with plugins enabled in Paseo settings or `~/.paseo/config.json`).
- **DeepSeek Harness (DSH)** `0.2.2-rc.1` or newer, with `dsh` available on `PATH`.
- **Node.js** `22.18.0` or newer.
- At least one configured model route and credentials in your source DSH home (`~/.dsh` or
  `DSH_HOME`).

`dsh` is the runtime used for headless Paseo sessions. A DSH profile stores configuration, not a
runtime version, so keep the `dsh` on `PATH` compatible with the Desktop build that created the
profile. The provider checks `dsh --version` before connecting and reports unsupported versions.

## Installation

### 1. Build and install the DSH bridge profile

```sh
cd bridge
npm ci --ignore-scripts
npm run build
npm run install-profile -- --dsh-home ~/.dsh
```

`install-profile` creates `profiles/paseo-bridge` in the target DSH home and links `bridge/` as
`dsh-paseo-bridge`. Omit `--dsh-home` to use `DSH_HOME` or `~/.dsh`, and pass `--force` to
refresh an existing profile.

### 2. Install the Paseo provider plugin

From the repository root:

```sh
npm ci --ignore-scripts
paseo plugin install .
paseo plugin ls
```

After pulling updates or editing plugin code, rebuild `bridge/` if needed (`npm run build:bridge`)
and run:

```sh
paseo plugin reload deepseek-harness-native
```

### 3. Create an agent and sync your profile

Create an agent in Paseo and select **DeepSeek Harness** (`deepseek-harness-native`) as the
provider.

By default, the provider boots DSH with an isolated home (`~/.dsh-paseo-bridge`). If your model
routes or settings live in `~/.dsh/settings.yaml`, open **Settings → Plugins → DeepSeek Harness**
or **DSH sync** in the sidebar to copy `settings.yaml`, `.env`, `.credentials.yaml`, `AGENTS.md`,
or optional bundles from your source profile (for example `desktop`).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | Source DSH home for profiles, credentials, and session storage. |
| `DSH_PASEO_HOME` | `~/.dsh-paseo-bridge` | Isolated DSH home used by the Paseo provider. |
| `DSH_PASEO_DEFAULT_MODEL` | `deepseek-official/deepseek-v4-flash` | Fallback `<provider>/<model>` id for the `paseo-bridge` profile. |
| `DSH_PASEO_DEFAULT_MODE` | `workspace-write` | Default permission mode for the `paseo-bridge` profile. |

### Isolated home behavior

When the provider starts a bridge process with `DSH_PASEO_HOME` enabled, it prepares the isolated
home automatically:

- **Links** `profiles`, `sessions`, `attachments`, and `storages` to `DSH_HOME` (directory symlinks
  on macOS/Linux, junctions on Windows) so existing sessions and profiles stay shared.
- **Copies** `.env`, `.credentials.yaml`, `.anonymous-user-id`, `AGENTS.md`, and `cordis.patch.yml`
  when absent in the isolated home.
- **Excludes** `settings.yaml` from automatic copying so DSH's first-boot settings migration cannot
  rename or rewrite your source `~/.dsh/settings.yaml`.

Sync `settings.yaml`, updated credentials, or optional DSH bundles explicitly through the **DSH
profile sync** UI or `npm run sync-profile` in `bridge/`. Note that UI-only DSH bundles may not
boot cleanly in the headless bridge.

## Security

- Credentials are never transmitted over the bridge protocol; the local DSH child process reads
  them from its DSH home.
- The isolated home holds its own copies of `.env` and `.credentials.yaml`, and DSH session logs
  may record files or outputs read during a turn. Review both before sharing logs.
- Local state files (`.env`, `.env.*`, `.credentials.yaml`, `settings.yaml`, `*.imported`) and
  build outputs (`bridge/lib/`, `dist/`) are excluded by `.gitignore`.

## Development

From the repository root:

```sh
npm run typecheck
npm test
npm run build:bridge
npm run typecheck:bridge
npm run test:bridge
```

Bridge smoke tests (inside `bridge/`):

```sh
cd bridge
npm run smoke
npm run smoke:turn
```

Both smoke scripts create a temporary DSH home and use a mock OpenAI-compatible server; they never
modify your user profile. See [`bridge/README.md`](bridge/README.md) for the JSON-RPC protocol v1
surface and bridge internals.

## Known limitations

- Child DSH subagents are not published as separate Paseo sessions; only the parent tool card is
  shown.
- `session.archive`, `session.unarchive`, and `session.revert` are not supported by bridge protocol
  v1.
- `session/list` returns no durable `title` or `description` and ignores `query` filters.
- Assistant text is delivered as committed messages rather than raw token deltas.
- A fresh profile's first boot imports `settings.yaml` (renaming it to `settings.yaml.imported`) and
  may briefly report an empty catalog; the provider retries catalog discovery for up to 10 seconds
  by default.
- DSH's own sandbox and approval rules still apply (`toolPolicy.preapproved` only satisfies the
  bridge's approval prompt; a `never` policy still rejects first).
- Plan mode, agent presets, and `providerOptions` have no native consumer in bridge protocol v1.
