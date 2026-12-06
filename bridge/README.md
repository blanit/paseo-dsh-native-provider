# dsh-paseo-bridge

This package is the `bridge/` workspace of the `paseo-dsh-native-provider` repository; the Paseo
provider plugin lives at the repository root.

`dsh-paseo-bridge` is a DSH-side Cordis plugin plus the `paseo-bridge` profile layer
(`cordis.patch.yml`). Paseo spawns one `dsh --profile paseo-bridge` child per active agent session
(plus short-lived children for `catalog` and `session/list`), speaking bridge protocol v1 over
newline-delimited stdio JSON-RPC. `stdout` carries protocol frames exclusively; all diagnostics go
to `stderr`. See [`src/protocol.ts`](src/protocol.ts) for wire types and validators.

## Install and run

```sh
npm ci --ignore-scripts && npm run build
node scripts/install-profile.mjs --dsh-home ~/.dsh   # creates profiles/paseo-bridge only
DSH_HOME=~/.dsh dsh --profile paseo-bridge           # serves protocol v1 on stdio
```

`install-profile.mjs` supports `--dsh-home <dir>`, `--name <profile>`, and `--force`.
`DSH_PASEO_DEFAULT_MODEL` (default `deepseek-official/deepseek-v4-flash`) and
`DSH_PASEO_DEFAULT_MODE` (default `workspace-write`) override the `cordis.patch.yml` profile
defaults.

## Protocol surface

- **Requests**: `initialize`, `catalog`, `session/open`, `session/resume`, `session/prompt`
  (`delivery: auto | steer`, message and command input), `session/cancel`, `session/configure`
  (`model`, `thinkingOption`, `mode`), `session/close`, `session/list`, `permission/respond`,
  `question/respond`, and `shutdown`.
- **Notifications**: every server notification uses method `event` with `{ sessionId, event }`.
- **Native services reused**: `agents.create/resume`, `agent.followup/steer/cancel`, `agent.model`,
  `permissionPresets`, `sessionPersistence`, `@deepseek-ai/dsh-mcp-client`, `systemPrompt`,
  `approval`, `userQuestions`, `commands`, and the session log. `session/open` and `session/resume`
  return the agent's native command list; running a command refreshes config afterward.
- **Capabilities**: core capabilities (`catalog`, `session/*`, `timeline`, `turn`, `mcp`, `thinking`,
  `prompt.steer`, `permission.tool_policy`, `session.configure.model|thinking`,
  `session.resume.context`) plus `system-prompt`, `permission`, `question`, `commands`,
  `image-input`, `modes`, and `persistence` when the corresponding native service is mounted.

## Sync from another profile

Because the Paseo provider runs an isolated bridge home (`~/.dsh-paseo-bridge` by default), changes
to source settings or bundles do not propagate automatically. Use the dry-run-first sync script:

```sh
# Preview copying settings.yaml and credential files
npm run sync-profile -- --settings --file .env --file .credentials.yaml

# Preview adding a headless-compatible bundle from the desktop profile
npm run sync-profile -- --bundle dsh-notify-me

# Apply the printed plan
npm run sync-profile -- --settings --file .env --file .credentials.yaml --apply
```

`settings.yaml` is copied into the isolated home so the next profile boot imports it through DSH's
standard settings migration. `--bundle` adds the bundle to the target profile manifest and links
its package from the source profile. UI-only bundles may not boot in the headless bridge; select
plugins deliberately. Experimental Auto review (`@deepseek-ai/dsh-experimental-auto-review`) is
already enabled by `cordis.patch.yml`.

## Verification

```sh
npm run typecheck    # tsc -p tsconfig.json --noEmit
npm test             # builds lib/ and runs unit tests in test/*.test.ts
npm run smoke        # child smoke: init, catalog, MCP mount, prompt, cancel, close, list, shutdown
npm run smoke:turn   # full turn: text, approval, question, MCP tool, resume
```

Both smoke scripts use a temporary `DSH_HOME` under the OS temp directory and never touch a user
profile; `smoke:turn` uses a local mock OpenAI-compatible server.

## Known limitations

- `persist: false` does not disable DSH persistence; DSH always writes its own session log.
- A fresh profile's first boot renames home `settings.yaml` to `settings.yaml.imported` and writes
  it into the profile's patch. The catalog stays empty until that import settles; the same boot
  then lists imported models, and later boots list them immediately. Restoring `settings.yaml`
  triggers import again on the next boot.
- `session/list` returns no `title`/`description` and ignores `query`: no durable title is composed
  here.
- Modes map to DSH permission presets only; `cordis.patch.yml` enables the experimental `auto`
  review preset alongside the three base modes. Plan mode and agent presets are not exposed.
- `providerOptions` is accepted and reported but has no native DSH consumer.
- `toolPolicy.preapproved` answers only the bridge's approval prompt; a `never` policy still rejects
  first.
- Child DSH subagents are not forwarded as Paseo sessions; the parent only shows the tool card and
  child id (deferred by decision).
- `session/resume` restores the native DSH session context and replays committed timeline rows.
  Paseo only primes provider history when the replay contains a notification, so the bridge emits a
  `"History restored."` notice first; without this replay, reloading an agent loses visible history.
- Questions require a runtime-root agent; image prompts require an attachment store and an
  image-capable model route.
- Assistant text arrives committed per message; raw provider deltas are not streamed.
- Command input creates no turn; its `session.prompt_result` is `{ type: "completed" }`.
