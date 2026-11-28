# Verification TODOs

Pending checks for the DSH native bridge. Paired bridge repo:
`the bridge repository`.

## Environment blockers

- [ ] **D: workspace-write ACL**: `pwsh` and write tools fail on `some Windows workspaces`
  with `SetNamedSecurityInfoW failed (Win32 5)`. Reads and model turns work. Re-test
  after running DSH's `diagnose-windows-sandbox-acl` repair; otherwise use `read-only`
  or `danger-full-access`.
- [ ] **DSH settings import**: `~/.dsh/settings.yaml` is imported and renamed by
  `dsh-settings` on profile boot. `settings.yaml` was restored; confirm the next
  `paseo-bridge` boot does not lose or rewrite unrelated user settings.
- [ ] **Cold-start catalog**: a brand-new `paseo-bridge` profile can return zero models
  on its first boot. Re-test with a fresh profile after the settings import settles.

## Real Paseo behavior

The bridge smoke tests cover these against a mock model; verify them through Paseo.

- [x] Permission/approval card appears and allow/reject works on a real tool call.
- [x] Steering is delivered during an active turn (`paseo send --behavior steer`).
- [x] Native commands: `/compact`, `/permission`, `/plan`, `/goal` (plus `/feedback`).
- [ ] Image prompt reaches an image-capable DSH route.
- [x] `ask_user_question` card renders and answers in Paseo.
- [ ] Plan-review questions render and approve/reject in Paseo.
- [ ] Subagent sessions appear and remain usable across resume.
- [ ] `session/list` returns titles/descriptions/query results, or document why not.

## Known gaps to decide

- [ ] Resume keeps model context but does not replay Paseo timeline rows
  (`timelineSize: 0`). Decide whether this is acceptable.
- [ ] Assistant text arrives as committed messages, not token deltas. Decide whether
  Paseo needs finer streaming.
- [ ] Remove the ACP fallback in `server/provider.ts` once the direct path is accepted.
- [ ] Decide whether to upstream the bridge protocol or replace it when DSH SDK adds
  cancel/close/model/MCP support.

## Evidence

- Bridge: `npm run typecheck`, `npm test` (43), `node scripts/smoke.mjs`,
  `node scripts/smoke-turn.mjs`.
- Provider: `npm run typecheck`, `npm test` (21).
- Real Paseo: direct provider run, read tool card, MCP `list_workspaces`, reload recall,
  cancel with no leftover child, archive with no leftover `dsh --profile paseo-bridge`.
- Real Paseo commands: `/permission` shows/sets mode and Paseo mode follows, `/plan` on/off,
  `/goal` view/set, `/compact` completes with a compaction row.
