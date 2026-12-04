# Verification notes

Verification notes for the DSH native bridge. The paired bridge is the
`bridge/` package in this repository.

## Environment blockers

- [x] **Windows workspace-write ACL: accepted, never repair.** ACLs must not be modified.
  `pwsh` and write tools stay unavailable under `workspace-write` on some Windows
  workspaces; use `read-only` or `danger-full-access` for tests. Do not run DSH's
  `diagnose-windows-sandbox-acl` repair.
- [x] **DSH settings import: verified in an isolated home.** First boot renames
  `settings.yaml` to `settings.yaml.imported` (contents unchanged) and writes the
  imported values into `profiles/paseo-bridge/cordis.patch.yml`. Restoring `settings.yaml`
  and booting again renames it again. Do not leave a settings file at that path in a home
  used to boot this profile unless the rename is acceptable.
- [x] **Cold-start catalog: transient only.** Fresh isolated home with copied `settings.yaml`
  and `.env`: first boot returned 0 models at ~7.7 s, then 8 models at ~9.2 s after the
  settings import settled. A second boot returned 8 models immediately. Paseo may need a
  one-time retry/wait on a brand-new profile.

## Real Paseo behavior

The bridge smoke tests cover these against a mock model; verify them through Paseo.

- [x] Permission/approval card appears and allow/reject works on a real tool call.
- [x] Steering is delivered during an active turn (`paseo send --behavior steer`).
- [x] Native commands: `/compact`, `/permission`, `/plan`, `/goal` (plus `/feedback`).
- [x] Auto review mode appears as the fourth Paseo mode, selects with `/permission auto` or
  `paseo agent mode auto`, and allowed a real read-tool call under review.
- [x] Image prompt reaches an image-capable DSH route (initial and follow-up images).
- [x] `ask_user_question` card renders and answers in Paseo.
- [x] Plan-review questions render and approve/reject in Paseo.
- [x] `session/list` returns titles/descriptions/query results, or document why not. **Documented:**
  the bridge returns only persistence/cwd/updatedAt and ignores `query`; DSH has no durable title
  in the listed header (see bridge README known limitations).

## Deferred by decision

- **Subagent forwarding:** not implemented now. The bridge does not forward DSH child sessions;
  Paseo shows only the parent's `subagent` tool card and child id. Do not schedule this work.
- **Windows workspace-write ACL:** do not modify ACLs. Treat `workspace-write` on affected
  Windows workspaces as unsupported and use `read-only` or `danger-full-access`.

## Known gaps to decide

- [x] Settings import: **isolated home implemented.** Default bridge home is
  `~/.dsh-paseo-bridge`; profiles/sessions/attachments/storages are linked, credentials
  copied, and `settings.yaml` is deliberately absent. The real `~/.dsh/settings.yaml`
  hash and mtime stayed unchanged across reload, new session, and resume.
- [x] Cold-start catalog: provider retries an empty catalog for up to 10 seconds; unit
  test covers an empty first response, and the real isolated session loaded normally.
- [x] Resume timeline: bridge replay is required and retained. Without it, Reload agent
  loses history. The replay begins with a "History restored." notification because Paseo
  only primes provider history when notifications are present. New agent `replay retest`
  retained user, tool, and assistant rows after Reload agent.
- [x] Assistant text streaming accepted as committed messages (4A); no token deltas.
- [x] Remove the ACP fallback in `server/provider.ts` once the direct path is accepted. **Done:**
  `server/provider.ts`, `server/acp-connector.ts`, and its test were recycled.
- [x] Keep the bridge protocol as the stable boundary; do not plan an SDK replacement now.

## Evidence

- Bridge: `npm run typecheck`, `npm test` (44), `node scripts/smoke.mjs`,
  `node scripts/smoke-turn.mjs`.
- Provider: `npm run typecheck`, `npm test` (21), including isolated-home and empty-catalog retry tests.
- Real Paseo: direct provider run, read tool card, MCP `list_workspaces`, reload recall,
  cancel with no leftover child, archive with no leftover `dsh --profile paseo-bridge`.
- Real Paseo commands: `/permission` shows/sets mode and Paseo mode follows, `/plan` on/off,
  `/goal` view/set, `/compact` completes with a compaction row.
- Real Paseo images: initial and follow-up PNG prompts on the configured test route
  returned the exact synthetic text (`IMAGE-TEST-42`, `FOLLOWUP-99`).
- Real Paseo auto review: the bridge profile exposed `auto` as "Auto review"; selecting it
  and running a read tool completed under the reviewer, then the agent returned to read-only.
- Real Paseo plan review: `exit_plan_mode` rendered a question card; Approve exited plan
  mode and executed, Keep planning returned feedback, dismiss cancelled. Test file edit reverted.
- Real Paseo subagents: the `subagent` tool ran and returned a child id, but Paseo listed
  no child session; only the tool card was visible. Deferred by decision.
- Manual timeline test: a new agent retained user prompts, the read tool card, and
  assistant replies after Reload agent. An earlier agent whose timeline had already been
  cleared could not be repaired by replay; new sessions hydrate correctly.
- Isolated DSH homes: first-boot settings import preserved the settings SHA-256 and wrote the
  profile patch; first-boot catalog was empty until the import settled, second boot listed
  eight models immediately. Test homes were temporary copies; the real `~/.dsh/settings.yaml`
  was not modified.
- Isolated bridge home: `~/.dsh-paseo-bridge` created; `profiles`, `sessions`, `attachments`,
  and `storages` linked to `~/.dsh`; credentials copied; no `settings.yaml`. New agent returned
  `ISOLATED-HOME-OK`, resumed agent returned `RESUME-OK`, and both source settings and profile
  patch hashes stayed unchanged.
