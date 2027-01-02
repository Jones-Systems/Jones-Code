# MCP tool catalog golden

`tool-catalog.ndjson` pins every tool the `t3-code` MCP server registers. For
each tool it records the input schema digest and which callers are offered the
tool. `SHA256SUMS` pins the manifest's bytes. `../ToolCatalog.golden.test.ts`
verifies both files in its default mode.

## Format

One compact JSON value per line, with every object's keys sorted, LF line
endings and a final newline. The formatter does not process `.ndjson`, so the
pinned bytes stay exact. The first line is the header:
`{"schema":"jones.mcp-tool-catalog/v1","tools":<count>}`. Every other line is
one tool, sorted by name:

- `name`: the tool name agents call.
- `inputSchemaSha256`: the SHA-256 of the tool's advertised input schema. This
  is the JSON Schema an agent receives from `tools/list` and `tool_search`.
  Before hashing, the schema is written as compact JSON with every object's
  keys sorted.
- `enabledWhen`: the name of the tool's `McpSchema.EnabledWhen` predicate, for
  example `hiddenFromOutsideClients`, or `always` when it has none.

## Provenance

Regenerated in write mode on 2027-01-01 EST while merging `main` at
`9193b6d6b2` into `908c6057d8`. Only `t3_queue` differs from `main`, retaining
the optional `basedOnUpdatedAt` input for queued edits.

Regenerated in write mode on 2027-01-02 EST on `main` at `93bfafca19`. The
catalog contains 205 tools. `t3_errors_list` and `t3_errors_report` let agents
read and report recorded errors. All other entries are unchanged.

Regenerated in write mode on 2027-01-01 EST while merging `main` at
`52dbdbd3fc` into `6c812602a7`. Only `t3_queue` differs from `main`, retaining
the optional `basedOnUpdatedAt` input for queued edits.

Regenerated in write mode on 2027-01-01 EST while merging `main` at
`bc96fe2c3d` into checklist subtasks. Only `t3_thread_checklist_update`
changes, adding nullable `parentId` to items and updates.

Regenerated in write mode on 2026-12-31 EST while merging T3 `5a1954c53dde`
into Jones `4ff1fa7d8e9d`. All 203 tools keep their visibility. Optional inputs
identify a dialog (`preview_dialog`), choose settlement (`pull_request_merge`),
target a single skill attempt (`t3_queue`), preserve message context and sender
on a linked handoff (`t3_thread_import`), and filter out local subagents
(`t3_thread_list`). The `t3_thread_launch` attachment description now specifies
fresh upload IDs. The eight-attachment limit stays in place.

Regenerated in write mode on 2026-12-27 EST while merging `main` at
`fc9fcf9f3e` into `f0f41ba5c0`. The catalog contains 203 tools. The two
profile inputs keep icon support. All other entries match `main`, including
both timer tools.

Regenerated in write mode on 2026-12-27 EST while merging `main` at
`cde5e98b79` into `1aa41c878d`. The catalog contains 201 tools. The
`t3_profile_create` and `t3_profile_update` inputs include icons, and every
other catalog entry matches `main`.

Regenerated in write mode on 2026-12-27 EST from `1dd72e7be2` plus sidebar
profile icons. Only `t3_profile_create` and `t3_profile_update` changed their
input schemas. Both accept a Lucide icon, an emoji, or an explicit null.

Regenerated in write mode on 2026-12-27 EST while merging `fdf55a2a3e` into
`5aed147572`. All 203 tools remain. Only `t3_queue` differs from `main`,
retaining the optional `basedOnUpdatedAt` input for queued edits.

Regenerated in write mode on 2026-12-27 EST after merging `941755bae5` into
`c441b7dbec`. The 203 tools include both timer tools and retain the five
updated input schemas for opaque IDs and observation tokens described below.

Regenerated in write mode on 2026-12-27 EST from `901281b494` plus redundant
timers. Added `bulletproof_timer` for threads and `t3_timer_replica` for linked
callers. The other 201 entries are unchanged.

Regenerated in write mode on 2026-12-27 EST from `b65dbbe954` plus the
runtime-only length checks for opaque IDs and observation tokens. Removed
those `maxLength` entries from the advertised inputs of `t3_thread_send`,
`t3_thread_request_fulfill`, `t3_thread_request_observe`,
`t3_thread_dependency_release` and `t3_remote_admission_recovery_status`.

Regenerated in write mode on 2026-12-26 EST from `787aa764fb` plus the
sidebar profile tools. Added `t3_profiles_list`, `t3_profile_create`,
`t3_profile_update` and `t3_profile_members_set`. The 197 existing entries
are unchanged.

Regenerated on 2026-12-26 EST on `work/enhanced-thread-checklists` from
`d805108baa` plus the checklist changes. Only `t3_thread_checklist_update`
changed. Item drafts and patches accept `needs_you` and optional `details`.

Generated on 2026-12-19 EST by the write mode of `ToolCatalog.golden.test.ts`
on `sync/t3-8f712c20-gates-after-main3`, the top of the upstream T3 Code sync
(upstream `15d46e5a8508` and `b1105c8d8a`) after it merged Jones `main` at
`f00d51ae72`. The catalog contains 192 tools. Upstream changed the input
schemas of 16 tools: `ci_logs`, `ci_rerun`, the six `pull_request_*` tools,
`request_secret`, `schedule_task`, `t3_theme_set`, `t3_thread_group`,
`t3_thread_import`, `t3_thread_launch`, `t3_thread_list` and
`t3_thread_send_attachments`. Their toolkit source changes match upstream's
`597f909ce78f..15d46e5a8508` diff. From `main`, the Dispatcher routing index
(#1849) adds `t3_routing_index` and changes the input schemas of
`t3_thread_workstream_set`, `t3_workstream_create`,
`t3_workstream_definition_apply` and `t3_workstream_update`. No tool is
dropped, and every Jones schema field from `main` is kept.

Regenerated on 2026-12-25 EST on `work/host-start-load-hold` (#1953) after it
merged `main` at `f95c80a205`. Only `t3_host_start_admission_set` changed: its
`custom` settings gain `loadHoldMode`, `loadSlowPercent` and `loadHoldPercent`.
After merging `main` at `37627d2adf`, write mode produced the same manifest as
the text merge. It contains 194 tools.

On 2026-12-24 EST, `schedule_task` gained `gateScript`. Only its line changed.
Its digest was computed from the tool's advertised schema by a standalone
script that first reproduced the previous digest, because tests do not run on
the authoring laptop. The catalog test confirms the result in CI.

On 2026-12-24 EST, write mode on `work/preview-durable-downloads`, based on
`main` at `f95c80a205`, added `preview_save_download`. The catalog now contains
193 tools. No other tool changed.

On 2026-12-24 EST, `preview_private_sign_in` was added by write mode: an agent
hands a browser tab to a person for a private sign-in. Only its line and the
count changed. Together with `preview_save_download`, the catalog contains 194
tools.

On 2026-12-24 EST, `t3_thread_organize` gained `ownerSelected`. Only its line
changed, regenerated by the write mode on top of `main` at `37627d2adf`.

On 2026-12-25 EST, `t3_routing_index` gained `environmentId` and
`t3_thread_search` gained `allProjects`. Only their lines changed. A standalone
script that first reproduced both previous digests computed the new ones,
because tests do not run on the authoring laptop. The catalog test confirms the
result in CI.

On 2026-12-25 EST, `t3_dispatcher_get` gained `runs`. Only its line changed. Its
digest was computed from the tool's advertised schema by a standalone script
that first reproduced the previous digest, because tests do not run on the
authoring laptop. The catalog test confirms the result in CI.

On 2026-12-25 EST, `t3_provider_consume_reset_credit` gained `binding`. Only its
line changed, regenerated by the write mode on top of `main` at `2b402e1565`.

On 2026-12-25 EST, write mode on `work/slot-pool-safety`, after it merged
`main` at `4d0710f7a3`, changed the input schemas of `pool_create` and
`pool_set_target`: `pool_set_target` gained `slotIndex` and `generation`, which
together name the one leaf that `releaseQuarantined` frees, and the descriptions
of `targetN` and `ceilingC` say exactly what they limit. No other tool changed.

On 2026-12-25 EST, write mode on `work/browser-handoff-broker-cli` based on
`main` at `42c5cfee38` added `preview_select_tab` and extended the inputs of
`preview_snapshot` and `preview_wait_for` for diagnostics and handoff checks.

On 2026-12-25 EST, write mode on `work/keep-queued-account-choice` at
`e444022bd268` with the queued edit changes added the optional
`basedOnUpdatedAt` input to `t3_queue`. No other tool changed.

The catalog comes from the registrations of `McpHttpServer.layer`, which the
test mirrors: `layerTools`, the workstream fleet peer tools, delegated launch
cancellation, delegated task stop and `layerToolSearch`. A test fails when that
list in `McpHttpServer.ts` changes. Some tools register only when their service
or configuration is present. The test provides all of them, including a fleet
checkpoint controller, so the manifest is the largest catalog a server can
offer. Registration only stores tool definitions; no tool handler runs.

The manifest holds tool names, digests and predicate names only. It holds no
credential, private data or user state.

Regenerated on 2026-12-26 EST in write mode while merging `main` at
`6eb91bb752` into `64baee449a`. All 195 entries from `main` are unchanged.
The two thread-only tools `t3_list_destructive_batch_approvals` and
`t3_cancel_destructive_batch_approval` bring the total to 197.

Regenerated on 2026-12-26 EST in write mode while merging `main` at
`553ad1b5c4`. `t3_thread_settle` gained `answer`. Only its line changed.

Regenerated on 2026-12-26 EST in write mode while merging upstream T3 Code
`d36eb1d8eb6` into `d0b28d13ebb`. All 197 tools are preserved (no tool added or
dropped). Seven tools changed input schema digests to match upstream's
`ba148309d809..d36eb1d8eb6` diff: `pull_request_read`, `pull_request_update`,
`read_pull_request_guide`, `watch_pull_request`, and `unwatch_pull_request`
(branch-PR default `number` and read cursor updates), `t3_thread_import` (`pin`
placement field), and `t3_worktree_handoff` (removed `continuationPrompt`).

## Verification

`vp test run apps/server/src/jones/mcp/toolCatalog/ToolCatalog.golden.test.ts`
runs in CI and checks:

- **Integrity.** `SHA256SUMS` lists the manifest with its exact digest. A
  changed or unlisted manifest fails, and the directory holds only these three
  files.
- **Composition.** The test's registrations match `McpHttpServer.layer`.
- **Catalog.** The registered tools equal the manifest exactly. A failure lists
  the dropped, added and changed tools. A renamed tool shows as one dropped and
  one added. A changed input schema or visibility shows as changed.

## Regeneration

Regeneration is manual only. CI never updates these files. After reviewing the
catalog change, run on a developer machine:

```sh
JONES_MCP_TOOL_CATALOG_WRITE=1 vp test run apps/server/src/jones/mcp/toolCatalog/ToolCatalog.golden.test.ts
```

Write mode refuses to run when `CI=true`, or when `CI` has any other value
except empty, `false` or `0`. It rewrites `tool-catalog.ndjson` and
`SHA256SUMS`. Do not edit either by hand.

Every changed line changes what agents can call. Review the diff, give the
reason in the pull request, and update the generation date and commit above.
