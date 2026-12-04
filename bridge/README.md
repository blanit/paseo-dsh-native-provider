# dsh-paseo-bridge

This package is the `bridge/` part of the DSH Paseo monorepo; the Paseo provider is at
the repository root.

DSH-side bridge for the Paseo native integration: a Cordis plugin plus the `paseo-bridge`
profile bundle. Paseo spawns one `dsh --profile paseo-bridge` child per agent session, and
that child serves protocol v1 over stdio JSON-RPC. stdout is protocol only; logs go to stderr.
Contract: `src/protocol.ts` (wire types and validators).

## Install and run
```sh
npm install && npm run build
node scripts/install-profile.mjs --dsh-home <DSH_HOME>   # creates profiles/paseo-bridge only
DSH_HOME=<DSH_HOME> dsh --profile paseo-bridge           # protocol v1 on stdio
```

`DSH_PASEO_DEFAULT_MODEL` / `DSH_PASEO_DEFAULT_MODE` set the profile defaults.

## Surface
`initialize`, `catalog`, `session/open`, `session/resume`, `session/prompt` (`delivery: auto |
steer`, message and command input), `session/cancel`, `session/configure` (model, thinkingOption,
mode), `session/close`, `session/list`, `permission/respond`, `question/respond`, `shutdown`;
every server notification is `event` with `{ sessionId, event }`. Native services are reused, not
reimplemented: `agents.create/resume`, `agent.followup/steer/cancel`, `agent.model`,
`permissionPresets`, `sessionPersistence`, the MCP client plugin, `systemPrompt`, `approval`,
`userQuestions`, `commands`, and the session log. `session/open` and `session/resume` return the
agent's native command list; commands refresh config after they run. Capabilities: `catalog`, `session/*`, `timeline`,
`turn`, `mcp`, `thinking`, `prompt.steer`, `permission.tool_policy`, `session.configure.model|thinking`,
`session.resume.context`, plus `system-prompt`, `permission`, `question`, `commands`, `image-input`,
`modes`, `persistence` when the owning service is mounted.

## Sync from another profile

The bridge home is isolated from the source DSH home, so settings and credentials do not
follow later source edits automatically. Use the dry-run-first sync entry:

```sh
# Copy settings.yaml and credentials for the next bridge boot.
npm run sync-profile -- --settings --file .env --file .credentials.yaml

# Add a headless-compatible bundle from the desktop profile.
npm run sync-profile -- --bundle dsh-notify-me

# Apply the printed plan.
npm run sync-profile -- --settings --file .env --file .credentials.yaml --apply
```

`settings.yaml` is copied into the isolated home; the next profile boot imports it through
DSH's normal settings migration. `--bundle` adds the bundle to the target profile manifest
and links its package from the source profile. UI-only bundles may not boot in the headless
bridge; select plugins deliberately. Auto review is already enabled by the bridge patch.

## Verification
```sh
npm run typecheck            # tsc --noEmit
npm test                     # unit tests: protocol, transport, timeline, catalog, MCP
node scripts/smoke.mjs       # child: init, catalog, MCP mount, prompt, cancel, close, list, shutdown
node scripts/smoke-turn.mjs  # full turn: text, approval, question, MCP tool, resume
```

Both smoke tests use an isolated `DSH_HOME` under the temp directory and never touch a user profile;
`smoke-turn` answers the model calls from a local mock.

## Known limitations
- `persist: false` does not disable DSH persistence; DSH always writes its own session log.
- A fresh profile's first boot renames the home `settings.yaml` to `settings.yaml.imported` and
  writes it into this profile's patch. The catalog is empty until that import settles; the same
  boot then lists the imported models, and later boots list them immediately. Restoring
  `settings.yaml` causes the next boot to rename it again.
- `session/list` returns no `title`/`description` and ignores `query`: no durable title is composed here.
- Modes map to DSH permission presets only; the bridge patch enables the experimental `auto` review preset alongside the three base modes. Plan mode and agent presets are not exposed.
- `providerOptions` is accepted and reported but has no native consumer.
- `toolPolicy.preapproved` answers only the bridge's approval question; a `never` policy still rejects first.
- Child DSH subagents are not forwarded as Paseo sessions; the parent only shows the tool card and child id. Deferred by decision; no forwarding work is scheduled.
- `session/resume` restores the native DSH session context and replays committed timeline
  rows. Paseo only primes provider history when the replay contains a notification; the
  bridge includes a stable "History restored." notice as that trigger. Without this replay,
  Reload agent loses the visible history.
- Questions need a runtime-root agent; images need an attachment store and an image-capable route.
- Assistant text arrives committed per message; raw provider deltas are not streamed.
- Command input creates no turn; its `session.prompt_result` is `{ type: "completed" }`.
