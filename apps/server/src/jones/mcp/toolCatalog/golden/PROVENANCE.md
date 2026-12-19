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
on `chore/restore-upstream-t3-browser`, merged with `main` at `ac49c3c61f`.
The catalog contains 191 tools. This update removes the Jones
`preview_recording_operation` tool, so the browser tools match upstream T3 Code.
It keeps the input schemas from `main` for `t3_thread_checklist_read` and
`t3_thread_checklist_update`: both accept an optional `checklistId` and
`showInChat`, and the update tool gains the `create_checklist` action.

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
