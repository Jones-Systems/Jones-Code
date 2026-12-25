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

The catalog comes from the registrations of `McpHttpServer.layer`, which the
test mirrors: `layerTools`, the workstream fleet peer tools, delegated launch
cancellation, delegated task stop and `layerToolSearch`. A test fails when that
list in `McpHttpServer.ts` changes. Some tools register only when their service
or configuration is present. The test provides all of them, including a fleet
checkpoint controller, so the manifest is the largest catalog a server can
offer. Registration only stores tool definitions; no tool handler runs.

The manifest holds tool names, digests and predicate names only. It holds no
credential, private data or user state.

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
