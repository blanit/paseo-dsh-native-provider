# DeepSeek Harness for Paseo

Run [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) as a native provider in
[Paseo](https://github.com/getpaseo/paseo). The integration uses DSH's native bridge protocol,
so Paseo works with DSH sessions, tools, permissions, questions, modes, and models directly.

## Repository layout

- **Root package**: Paseo provider plugin. Registers `deepseek-harness-native`, starts one DSH
  process per agent session, and maps bridge events into Paseo timeline items.
- **[`bridge/`](bridge/README.md)**: DSH-side Cordis plugin and `paseo-bridge` profile bundle.
  Serves protocol v1 over stdio JSON-RPC and reuses DSH's native services.

```text
Paseo daemon
  └─ provider (root)
       └─ dsh --profile paseo-bridge
            └─ bridge/ plugin
```

## Features

- Native DSH models, reasoning levels, and permission modes.
- Native tool cards, approvals, plan review, and user questions.
- Session persistence, resume, and committed timeline replay.
- Image input for image-capable DSH routes.
- Native slash commands, including `/permission`, `/plan`, `/goal`, `/compact`, and `/feedback`.
- Optional Auto review mode.
- Profile sync UI for settings, credentials, and selected bundles.

## Requirements

- Paseo 0.17.4 or newer.
- A DSH build that includes the `paseo-bridge` profile and the bridge package.
- Node.js 22.18 or newer for building the bridge.
- A model route and credentials configured in the source DSH home.

## Installation

### 1. Install the DSH bridge

```sh
cd bridge
npm install
npm run build
npm run install-profile -- --dsh-home ~/.dsh
```

`install-profile` creates or updates `profiles/paseo-bridge` in the DSH home. Omit
`--dsh-home` to use `DSH_HOME` or `~/.dsh`.

### 2. Install the Paseo provider

From the repository root:

```sh
npm install
paseo plugin install .
paseo plugin reload deepseek-harness-native
```

### 3. Create an agent

Create an agent in Paseo and select **DeepSeek Harness** (`deepseek-harness-native`) as the
provider. The provider starts DSH with an isolated home by default. Use **Settings → Plugins →
DeepSeek Harness** or the **DSH sync** screen to copy settings and credentials from another
profile when needed.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | Source DSH home used for profiles, credentials, and session storage. |
| `DSH_PASEO_HOME` | `~/.dsh-paseo-bridge` | Isolated DSH home used by the Paseo bridge. |
| `DSH_PASEO_DEFAULT_MODEL` | Profile default | Default model for the `paseo-bridge` profile. |
| `DSH_PASEO_DEFAULT_MODE` | `workspace-write` | Default permission mode for the bridge profile. |

The isolated home links `profiles`, `sessions`, `attachments`, and `storages` to the source
home. It copies `.env`, `.credentials.yaml`, and `AGENTS.md`, but deliberately leaves out
`settings.yaml` so DSH's settings import cannot rename the source file. The settings page can
sync these files explicitly; bundle additions remain opt-in.

## Security

The bridge never forwards credentials through the protocol. The DSH child reads credentials
locally from its home. The isolated home contains its own copy of credential files, and DSH
session logs may contain whatever an agent reads or writes. Review both before sharing logs or
committing files. `.env`, `.credentials.yaml`, and `settings.yaml` are ignored by Git.

## Development

```sh
npm run typecheck
npm test
npm run typecheck:bridge
npm run test:bridge
```

Bridge smoke tests:

```sh
cd bridge
node scripts/smoke.mjs
node scripts/smoke-turn.mjs
```

The smoke tests use a temporary DSH home and a mock model; they do not touch the user's profile.
See [`bridge/README.md`](bridge/README.md) for the protocol surface and bridge limitations.

## Known limitations

- DSH child subagents are not published as Paseo sessions; only the parent tool card is shown.
- Archive and revert are not supported by bridge protocol v1.
- `session/list` has no durable title or description and ignores query filters.
- Assistant text is delivered as committed messages; raw token deltas are not streamed.
- A fresh profile's first boot imports `settings.yaml` and may briefly report an empty catalog.
