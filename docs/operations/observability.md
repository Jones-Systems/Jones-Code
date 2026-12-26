# Observability

> For maintainers. Using Jones Code? See [docs/user](../user/).

Jones Code has one server-side observability model:

- pretty logs go to stdout for humans
- completed spans go to a local NDJSON trace file
- traces, metrics, and logs can also be exported over OTLP to a real backend like Grafana LGTM

The local trace file is the persisted source of truth for normal local launches. Those launches do not
write a separate server log file, but SSH-managed launches also persist the remote process's
stdout/stderr at `~/.t3/ssh-launch/<state>/server.log`. Each managed launch starts that file
empty, so it holds only the latest launch's output.

## Where To Find Things

### Logs

Logs are human-facing:

- destination: stdout
- format: `Logger.consolePretty()`
- normal local persistence: none
- SSH-managed launch persistence: `~/.t3/ssh-launch/<state>/server.log`
- remote export: OTLP only, when configured

If you want a log message to show up in the trace file, emit it inside an active span with `Effect.log...`. `Logger.tracerLogger` will attach it as a span event.

Configuring a logs endpoint takes over that job. The server then exports log records, which cover
every message instead of only the ones inside an active span and carry the trace and span ids so
they still line up with the trace. `Logger.tracerLogger` is dropped in that mode, so the same
message is not exported twice and the trace file stops carrying log messages. stdout output and
SSH-managed launch persistence stay unchanged either way.

### Traces

Completed spans are written as NDJSON records to `serverTracePath`. The default depends on how the
server starts: production and explicitly configured homes use
`<home>/userdata/logs/server.trace.ndjson` (so `~/.t3/userdata/...` by default, or
`/custom/path/userdata/...` with `--home-dir /custom/path`), a linked worktree dev run uses
`<worktree>/.t3/userdata/logs/server.trace.ndjson`, and an implicit dev run outside a linked
worktree uses `~/.t3/dev/logs/server.trace.ndjson`.

The main trace can rotate within minutes on a busy server, so two smaller logs beside it, in the
same format, last longer. `failed-spans.ndjson` keeps every span that ended in failure (20 MB in
total), and `slow-spans.ndjson` keeps every span of one second or longer (8 MiB in total). Look in
the failed-span log first for a thread that did not start. **Settings → Diagnostics** includes its
failures. `t3 trace summary` does not, unless `T3CODE_TRACE_FILE` names that file.

Important fields common to both record types:

- `type`: `effect-span` or `otlp-span`
- `name`: span name
- `traceId`, `spanId`, `parentSpanId`: correlation
- `durationMs`: elapsed time
- `attributes`: structured context
- `events`: embedded logs and custom events

`effect-span` records also contain `exit` with `Success`, `Failure`, or `Interrupted`. `otlp-span`
records instead carry OTLP resource, scope, and optional status fields.

The `TraceRecord`, `EffectTraceRecord`, and `OtlpTraceRecord` schemas live in
`packages/shared/src/observability.ts`.

SQL statement spans (named `sqlite`) and `sql.transaction` spans carry `db.connection` and
`db.lock_wait_ms`. `db.connection` is `writer` for the read-write connection or `reader` for a
read-only one. For a database file both run in worker threads; an in-memory database has only a
writer, on the event loop. `db.lock_wait_ms` is the part of the
span spent waiting for that connection, behind other SQL. That wait does not block the event loop,
so subtract it before you blame a slow span on the query. Statements inside a transaction use its
connection and do not carry these attributes.

An MCP request over HTTP has a `McpHttpServer.authenticateRequest` span that covers only admitting
it: the credential check, the mode limit, and the Linked environments gate. The request runs after
it, under the `McpServer.…/<method>` span, and each tool call has its own `mcp.tool.<name>` span
that times it. That span's attributes name the tool, never its arguments.

DPoP proof failures include the safe `environment.dpop.failure_code` span
attribute. A `time_window` failure means that a signed proof was too old or too
far in the future for the environment server's allowed window. It can point to
a date or time problem on either device, but it can also result from a delayed
request.

#### Summarize the trace file

`t3 trace summary` reads the trace file and its rotated backups directly, so it works while the
server is stalled or stopped. It prints counts, rates, and latency percentiles per span name. Use
it to measure background work or to compare two builds.

```bash
t3 trace summary --since 30m --limit 40
```

It reads `T3CODE_TRACE_FILE` if set, else `<home>/userdata/logs/server.trace.ndjson` for
`--base-dir` or `T3CODE_HOME`, plus the `T3CODE_TRACE_MAX_FILES` rotated backups. For a dev run or
a copied file, set `T3CODE_TRACE_FILE`. `--since 30m` keeps spans that ended in the last 30
minutes. The rate is per minute between the first and last span end.

### Separate lifetimes from request latency

A long-lived socket or subscription is not a slow request. The `/ws` upgrade's
server span is named `GET` and lasts until the socket closes. Streaming RPC
server spans (methods with `rpc.stream: true`)
also last for the stream. The `t3_rpc_request_duration` metric includes those
lifetimes; exclude them before calculating request latency. The stream tag is
an attribute on server spans, not a new metric label.

Renderer traces arrive as `otlp-span` records from service `t3code-web` through
`/api/observability/v1/traces` at the primary environment's server, even when the
request targets another environment. Effect 4.0.5 names client RPC spans by the
bare method name; streaming methods are lifetimes too. HTTP client spans use
names such as `GET` and `POST`, so a name alone cannot identify their role. Use
span kind, parentage and attributes; the Diagnostics page does not currently
show span kind.

For a foreground delay, identify both the target environment and the server
receiving the renderer's traces:

- Thread open: cold opens normally use HTTP. Follow renderer
  `clientRuntime.state.fetchEnvironmentBoundedThreadSnapshot` and
  `clientRuntime.state.executeAuthenticatedEnvironmentHttpRequest` to server
  `environment.orchestration.threadBoundedSnapshot` and its child
  `http.orchestration.loadThreadSnapshotWindow`; older history uses server
  `environment.orchestration.threadHistoryPage`. Inspect child `db.connection`
  and `db.lock_wait_ms`. Socket resume and fallback use
  `ws.orchestrationV2.subscribeThread` and `ws.orchestrationV2.threadSnapshotThenLive`, which measure
  setup; `ws.rpc.orchestration.subscribeThread` measures the stream lifetime.
- Send: pair server `ws.rpc.orchestration.dispatchCommand` with renderer
  `orchestration.dispatchCommand` by method and time. WebSocket client and server
  spans do not share a trace. Their elapsed-time difference can include client,
  network and event-loop delay.
- Git: checkpoint capture uses `VcsProcess.run`; compare it with
  `VcsProcess.runUnbounded` to see time outside subprocess execution, including
  permit wait, `gh` wait and retries. For `GitVcsDriverCore`, compare the enclosing
  operation with its `runGitCommand` child. Neither difference isolates only
  semaphore wait.
- Whole-server pauses: correlate nearby operation spans with
  `event-loop-stalls.ndjson`, using the interpretation below.

Trace files can contain request URLs and query strings, workspace paths,
thread identifiers and failure causes. Share only
fields needed for the investigation, rather than raw files. WebSocket tickets
are redacted by the shared HTTP observability layer; this does not sanitize
historical traces or every other sensitive attribute.

### Metrics

Metrics are not written to a local file.

- local persistence: none
- remote export: OTLP only, when configured
- current definitions: `apps/server/src/observability/Metrics.ts`

If OTLP is not configured, metrics still exist in-process, but you will not have a local artifact to inspect.

Pool timings use the existing metric registry through the Jones pool adapter.
Reader queue, startup, checkpoint admission, worker execution, estimated reply and
lease duration are separate. Compute admission, queue, startup, job and
`request_round_trip` are parent-local intervals. The roundtrip includes guardian
arm/disarm, execution and result delivery. Child-local `execute` timestamps bracket
open, list, path/content search, refresh and close, including awaited failure or
cancellation cleanup. `reply` measures chunk preparation, serialization, credit
waits and writes up to terminal-envelope preparation, separately from execution.
`parent_continuation` covers post-validation terminal credit/disarm completion and the
supervisor's result fence/readiness update; it excludes later caller work.

Each request optionally exchanges parent-send, child-receive, child-terminal and
parent-receive monotonic timestamps. Different clock origins and asymmetric
latency are allowed. `reply_delivery` is the midpoint of a nonnegative interval,
with lower/upper bounds and half-width uncertainty; it includes terminal encoding
and pipe scheduling through parent frame decode/validation, and is never exact
network transfer. The clock-offset interval
allows 1 ms resolution plus 1000 ppm relative drift over the bounded exchange.
Out-of-envelope clock evidence makes the estimate unavailable. Roundtrip minus
execution is never reported as exact transfer. Missing timing is `null` in
observations and qualification reports; the metric adapter sets
`jones_server_pool_timing_available` to zero without inserting a zero duration.

Validated guardian RSS samples flow through the same nonthrowing observer to
`jones_server_compute_resident_bytes`, preserving bytes exactly. RSS is sampled
independently on FD3; it is not a hard memory cap. Qualification retains raw
timing/bounds/RSS observations alongside separate aggregate OS samples. Generation
is a per-slot gauge instead of an ever-growing metric label; PIDs and clock values
are not labels.

Native scan/warmup gauges are incomplete readiness samples. Zero does not prove
native quiescence. `activeForegroundOpenRefresh`, `chargedAllocations` and
`retiringGenerations` measure different lifetimes; only captured exit followed by
durable retirement releases a generation's charges. Keep paths, SQL, content and
credentials out of all pool metric labels. The adapter swallows sink failure and
retains no observation queue.

### History Mirror Syncs

`history-mirror-syncs.ndjson`, next to the trace file, has one line for each sync of a history
mirror and one for each page a source sends. It holds counts, times and environment ids, never
titles or text, and rotates at 1 MiB with one backup.

- A `mirror` line splits the sync's `durationMs` into `waitMs` for the source and main-thread time
  by step in `steps`. `longestBlockMs` and `longestBlockStep` name the longest stretch that let
  nothing else run. `refetchReasons` says why threads were fetched whole after a delta.
- A `source` line has the time to select, export and serialize the page, and `messagesSent` against
  `messagesInWindow`, which is what whole threads would have sent.

`t3 jones history-mirror status` shows the last sync and the slowest of the last 50 since the server
started.

### Event Loop Stalls

`apps/server/src/observability/EventLoopMonitor.ts` samples the server's event loop every 30 s. When
the loop stalled for more than 2 s since the previous sample, it records a root
`server.eventLoop.stall` span with a warning. The span has trace level `Warn`, so it stays when
`T3CODE_TRACE_MIN_LEVEL` is `Warn`. The warning shows in Settings > Diagnostics unless OTLP logs are
on. The span time is when the sample ran, not when the stall happened.

The trace file rotates in well under an hour on a busy server, so each stall is also appended as one
NDJSON line to `event-loop-stalls.ndjson`, next to the trace file. A line has `time` and the span
attributes. The file keeps the last 1000 or more stalls, with one rotated backup
(`event-loop-stalls.ndjson.1`). Use it to see how often a server stalls over days.

A line also has `activity` and `activityMs` when one named piece of work filled at least half of the
stall. Only the history mirror names its work so far (`history-mirror: <step>`), so a stall without
them can still have any other cause.

Some delay is not recorded:

- `delayMaxMs` is the longest stall, and can undercount it by up to 1 s. The 2 s threshold applies to
  this value, so a stall over 3 s is normally recorded, and a shorter one can be missed. A stall
  that ends just as a sample runs can be missed too.
- Time the computer spends asleep reads as delay on macOS and Windows. So a sample only counts when
  the loop was busy, not waiting for events, for at least `delayMaxMs`. Busy time covers the whole
  window, so a short sleep in an otherwise busy window can still record a false stall. The span then
  shows CPU time far below `delayMaxMs`.
- The first sample after launch is skipped. Startup work such as migrations and projection bootstrap
  can block the loop for seconds on a large database.

CPU times and page faults cover the whole process over the whole window since the previous sample.
The window is nominally 30 s, but a long stall delays the sample and makes the window longer. Other
work in the window can hide a wait, so only CPU time far below `delayMaxMs` proves the thread was
waiting. Read CPU together with page faults:

- High `cpuSystemMs` with many page faults means memory pressure. Major faults are reads from disk or swap.
  On macOS, reads from compressed memory are minor faults plus system CPU.
- High `cpuUserMs` with few page faults means JavaScript work or garbage collection.
- Low CPU with few major page faults points at synchronous disk I/O, such as SQLite reads or trace
  file writes.
- Many `involuntaryContextSwitches` mean other processes were competing for the CPU.

### Related Artifacts

Provider event NDJSON files still exist for provider runtime streams. Those are separate from the main server trace file.

## Run The Server In Instrumented Mode

There are two useful modes:

- local-only: stdout + local `server.trace.ndjson`
- full local observability: stdout + local trace file + OTLP export to Grafana/Tempo/Prometheus

The local trace file is always on. OTLP export is opt-in. It sends diagnostics
to a collector for analysis; it does not accelerate requests. Start with local
diagnostics. Enabling export needs an approved receiver and agreement on the
data sent, and changing startup configuration requires its own operational scope.

Use the installed Jones build, not `npx t3`: the npm package belongs to upstream
T3 Code. The installed Jones build's `t3 triage` playbook targets Jones source and the Jones issue tracker,
keeps server and client build attribution separate, and requires explicit permission
for bounded private-state inspection and diagnostic uploads. Start with bounded local
trace summaries and this guide; see
[`triagePrompt.ts`](../../apps/server/src/triage/triagePrompt.ts).

### Option 1: Local Traces Only

You do not need any extra env vars. Just run the app normally and inspect `server.trace.ndjson`.

Examples:

```bash
t3 # Use the verified installed Jones build, which retains this command name.
```

```bash
vp run dev
```

```bash
vp run dev:desktop
```

### Option 2: Run With A Local LGTM Stack

#### 1. Start Grafana LGTM

```bash
docker run --name lgtm \
  -p 3000:3000 \
  -p 4317:4317 \
  -p 4318:4318 \
  --rm -ti \
  grafana/otel-lgtm
```

Then open `http://localhost:3000`.

Default Grafana login:

- username: `admin`
- password: `admin`

#### 2. Export OTLP env vars

For endpoint settings and startup precedence, see the
[user telemetry guide](../user/telemetry.md#export-diagnostics-to-your-own-receiver).
In a worktree, use `vp run dev` to keep state isolated.

```bash
export T3CODE_OTLP_TRACES_URL=http://localhost:4318/v1/traces
export T3CODE_OTLP_METRICS_URL=http://localhost:4318/v1/metrics
export T3CODE_OTLP_LOGS_URL=http://localhost:4318/v1/logs
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=development
```

Optional:

```bash
export T3CODE_TRACE_MIN_LEVEL=Info
export T3CODE_TRACE_TIMING_ENABLED=true
```

#### 3. Launch the app from that same shell

CLI:

```bash
t3 # Use the verified installed Jones build, which retains this command name.
```

Monorepo web/server dev:

```bash
vp run dev
```

Monorepo desktop dev:

```bash
vp run dev:desktop
```

Packaged desktop app:

Launch the actual app executable from the same shell so the desktop app and embedded backend inherit `T3CODE_OTLP_*`.

macOS app bundle example:

```bash
T3CODE_OTLP_TRACES_URL=http://localhost:4318/v1/traces \
T3CODE_OTLP_METRICS_URL=http://localhost:4318/v1/metrics \
T3CODE_OTLP_LOGS_URL=http://localhost:4318/v1/logs \
"/Applications/Jones Code.app/Contents/MacOS/Jones Code"
```

Direct binary example:

```bash
T3CODE_OTLP_TRACES_URL=http://localhost:4318/v1/traces \
T3CODE_OTLP_METRICS_URL=http://localhost:4318/v1/metrics \
T3CODE_OTLP_LOGS_URL=http://localhost:4318/v1/logs \
./path/to/your/desktop-app-binary
```

Do not rely on launching from Finder, Spotlight, the dock, or the Start menu after setting shell env vars. Those launches usually will not pick them up.

#### 4. Fully restart after changing env

The backend reads observability config at process start. If you change OTLP env vars, stop the app completely and start it again.

## How To Use Traces And Metrics To Debug The Server

### Start With The Local Trace File

The trace file is the fastest way to inspect raw span data.

Resolve the path for the launch mode once. Production and explicitly configured homes store runtime
state under the base directory's `userdata` folder:

```bash
TRACE_FILE="${T3CODE_HOME:-$HOME/.t3}/userdata/logs/server.trace.ndjson"
```

A dev server started from a linked worktree defaults to that worktree's local home:

```bash
TRACE_FILE="$WORKTREE/.t3/userdata/logs/server.trace.ndjson"
```

Only an implicit dev run outside a linked worktree uses the shared dev directory:

```bash
TRACE_FILE="$HOME/.t3/dev/logs/server.trace.ndjson"
```

Tail the selected file:

```bash
tail -f "$TRACE_FILE"
```

Show failed spans:

```bash
jq -c 'select(.type == "effect-span" and .exit._tag != "Success") | {
  name,
  durationMs,
  exit,
  attributes
}' "$TRACE_FILE"
```

Show slow spans:

```bash
jq -c 'select(.durationMs > 1000) | {
  name,
  durationMs,
  traceId,
  spanId
}' "$TRACE_FILE"
```

Inspect embedded log events:

```bash
jq -c 'select(any(.events[]?; .attributes["effect.logLevel"] != null)) | {
  name,
  durationMs,
  events: [
    .events[]
    | select(.attributes["effect.logLevel"] != null)
    | {
        message: .name,
        level: .attributes["effect.logLevel"]
      }
  ]
}' "$TRACE_FILE"
```

Follow one trace:

```bash
jq -r 'select(.traceId == "TRACE_ID_HERE") | [
  .name,
  .spanId,
  (.parentSpanId // "-"),
  .durationMs
] | @tsv' "$TRACE_FILE"
```

Filter orchestration commands:

```bash
jq -c 'select(.attributes["orchestration_v2.command_type"] != null) | {
  name,
  durationMs,
  commandType: .attributes["orchestration_v2.command_type"],
  threadId: .attributes["orchestration_v2.thread_id"]
}' "$TRACE_FILE"
```

Filter git activity:

```bash
jq -c 'select(.attributes["git.operation"] != null) | {
  name,
  durationMs,
  operation: .attributes["git.operation"],
  cwd: .attributes["git.cwd"],
  hookEvents: [
    .events[]
    | select(.name == "git.hook.started" or .name == "git.hook.finished")
  ]
}' "$TRACE_FILE"
```

### Use Tempo When You Need A Real Trace Viewer

Tempo is better than raw NDJSON when you want to:

- search across many traces
- inspect parent/child relationships visually
- compare many slow traces
- drill into one failing request without hand-joining by `traceId`

Recommended flow in Grafana:

1. Open `Explore`.
2. Pick the `Tempo` data source.
3. Set the time range to something recent like `Last 15 minutes`.
4. Start broad. Do not begin with a very narrow query.
5. Look for spans from the `t3code-server` or `t3code-desktop` service, then narrow by span name or
   attributes.

Good first searches:

- service name `t3code-server` or `t3code-desktop`, plus a resource attribute such as
  `deployment.environment.name`
- span names like `sendTurn` or a Git operation such as `GitVcsDriver.statusDetails.status`
- Git spans whose `git.operation` attribute identifies the operation
- orchestration spans with attributes like `orchestration_v2.command_type`

Once you know traces are arriving, narrower TraceQL queries for names such as `sendTurn` or Git
operation names become useful.

### Use Metrics To See Systemic Problems

Traces are best for one request. Metrics are best for trends.

Good metric families to watch:

- `t3_rpc_request_duration`
- `t3_orchestration_command_duration`
- `t3_provider_turn_duration` (how long the provider adapter takes to start a turn, not the turn's run time)
- `t3_git_command_duration`

Counters tell you volume and failure rate:

- `t3_rpc_requests_total`
- `t3_orchestration_commands_total`
- `t3_provider_turns_total`
- `t3_git_commands_total`

Webhooks have their own families:

- `t3_webhook_deliveries_total` by `outcome` and `source` (`relay` or `direct`). Beyond what the
  sender sees, `queue_full` means a task already had its limit of deliveries waiting,
  `prompt_too_long` means the filled-in prompt passed the provider limit, `duplicate` means
  the relay delivered a request this environment had already run, and `unavailable` means the
  environment could not record the request, answered 503 and ran nothing.
- `t3_webhook_runs_total` by `outcome` (`started`, `skipped`, `failed`) for the runs those
  deliveries start, which happen after the sender has its answer.
- `t3_webhook_held_delay` for how long requests the relay held waited before arriving.

- `t3_secret_requests_total` by `status` (`saved`, `declined`, `cancelled`, `timed_out`) for secrets
  agents asked users for, and `t3_secret_refs_consumed_total` by `result` (`used`, `rejected`) for
  tools redeeming them. Neither ever carries a value.

`ScheduledTaskService.triggerWebhook` spans carry the same outcome per request, and each run
started from a delivery is its own `ScheduledTaskService.runWebhookDelivery` trace. For a request
the relay forwarded, the span also goes to the T3 Connect trace export as a child of the relay's
span; requests that reach the environment directly never join a sender's trace.

Use metrics when the question is:

- "is this always slow?"
- "did this get worse after a change?"
- "which command type is failing most often?"

Use traces when the question is:

- "what happened in this specific request?"
- "which child span caused this one slow interaction?"
- "what logs were emitted inside the failing flow?"

## Common Workflows

### "Why did this request fail?"

1. Start with the local NDJSON file.
2. Find `effect-span` records where `exit._tag != "Success"`.
3. Group by `traceId`.
4. Inspect sibling spans and span events.
5. If needed, move to Tempo for the full trace tree.

### "Why is the UI feeling slow?"

1. Exclude socket and subscription lifetimes, then inspect foreground spans as
   described in [Separate lifetimes from request latency](#separate-lifetimes-from-request-latency).
2. Check child spans for sqlite, git, provider, or terminal work.
3. Look at the matching duration metrics to see whether the slowness is systemic.
4. If the server looks healthy, run `t3 app profile` to see what keeps the desktop app's window busy.
   See [Renderer CPU profile](./jones-performance-diagnostics.md#renderer-cpu-profile-of-the-running-app).

### "Are git hooks causing latency?"

1. Filter `git.operation` spans.
2. Inspect `git.hook.started` and `git.hook.finished` events.
3. Compare hook timing to the enclosing git span duration.

### "Why do I have spans locally but nothing in Grafana?"

Usually one of these is true:

- `T3CODE_OTLP_TRACES_URL` was not set
- the app was launched from a different environment than the one where you exported the vars
- the app was not fully restarted after changing env
- Grafana is looking at the wrong time range or service name

If the local NDJSON file is updating, local tracing is working. The problem is almost always OTLP export configuration or process startup.

## How To Think About Adding Tracing To Future Code

### Prefer Boundaries Over Tiny Helpers

Good span boundaries:

- RPC methods
- orchestration command handling
- provider adapter calls
- external process calls
- persistence writes
- queue handoffs

Avoid tracing every tiny helper. Most helpers should inherit the active span rather than create a new one.

### Reuse `Effect.fn(...)` Where It Already Exists

The codebase already uses `Effect.fn("name")` heavily. That should usually be your first tracing boundary.

For ad hoc work:

```ts
import { Effect } from "effect";

const runThing = Effect.gen(function* () {
  yield* Effect.annotateCurrentSpan({
    "thing.id": "abc123",
    "thing.kind": "example",
  });

  yield* Effect.logInfo("starting thing");
  return yield* doWork();
}).pipe(Effect.withSpan("thing.run"));
```

### Put High-Cardinality Detail On Spans

Use span annotations for IDs, paths, and other detailed context:

```ts
yield *
  Effect.annotateCurrentSpan({
    "provider.thread_id": input.threadId,
    "provider.request_id": input.requestId,
    "git.cwd": input.cwd,
  });
```

### Keep Metric Labels Low Cardinality

Good metric labels:

- operation kind
- method name
- provider kind
- aggregate kind
- outcome

Bad metric labels:

- raw thread IDs
- command IDs
- file paths
- cwd
- full prompts
- full model strings when a normalized family label would do

Detailed context belongs on spans, not metrics.

### Use Logs As Span Events

Logs inside a span become part of the trace story:

```ts
yield * Effect.logInfo("starting provider turn");
yield * Effect.logDebug("waiting for approval response");
```

Those messages show up as span events because `Logger.tracerLogger` is installed.

### Use The Pipeable Metrics API

`withMetrics(...)` is the default way to attach a counter and timer to an effect:

```ts
import { someCounter, someDuration, withMetrics } from "../observability/Metrics.ts";

const program = doWork().pipe(
  withMetrics({
    counter: someCounter,
    timer: someDuration,
    attributes: {
      operation: "work",
    },
  }),
);
```

## Detailed API Reference

### Runtime Wiring

The server observability layer is assembled in `apps/server/src/observability/Observability.ts`.

It provides:

- pretty stdout logger
- `Logger.tracerLogger`
- local NDJSON tracer
- optional OTLP trace exporter
- optional OTLP metrics exporter
- optional OTLP log exporter
- Effect trace-level and timing refs

The desktop main process is a second producer, assembled in
`apps/desktop/src/app/DesktopObservability.ts`. It reads the same `T3CODE_OTLP_*` names and the same
Settings entries as the backend it supervises, and covers work the backend cannot see: app startup,
window and menu handling, backend supervision, and updates. It reports as service
`t3code-desktop`, so a collector shows it alongside the backend rather than mixed into it. It
exports traces and logs only; the main process records no metrics, so the metrics endpoint applies
to the backend alone.

### Env Vars

Local trace file:

- `T3CODE_TRACE_FILE`: override trace file path
- `T3CODE_TRACE_MAX_BYTES`: per-file rotation size, default `10485760`
- `T3CODE_TRACE_MAX_FILES`: rotated file count, default `10`
- `T3CODE_TRACE_BATCH_WINDOW_MS`: flush window, default `1000`
- `T3CODE_TRACE_MIN_LEVEL`: minimum trace level, default `Info`
- `T3CODE_TRACE_TIMING_ENABLED`: enable timing metadata, default `true`

OTLP export:

- `T3CODE_OTLP_TRACES_URL`: OTLP trace endpoint
- `T3CODE_OTLP_METRICS_URL`: OTLP metric endpoint
- `T3CODE_OTLP_LOGS_URL`: OTLP log endpoint
- `T3CODE_OTLP_EXPORT_INTERVAL_MS`: export interval, default `10000`
- `T3CODE_OTLP_HEADERS`: extra headers for all three exporters, same format as
  `OTEL_EXPORTER_OTLP_HEADERS`: comma-separated `key=value` pairs with percent-encoded values.
- `T3CODE_OTLP_PROTOCOL`: `http/json` (default) or `http/protobuf`

The server and the desktop app also read the standard
`OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` and generic `OTEL_EXPORTER_OTLP_ENDPOINT` (with
`/v1/traces`, `/v1/metrics`, or `/v1/logs` appended), for a collector expecting those instead. A
non-blank `T3CODE_OTLP_*_URL` wins over either, and a per-signal endpoint wins over the generic one
for its signal. A blank value counts as unset. A signal with an OTEL endpoint takes its headers from
`OTEL_EXPORTER_OTLP_HEADERS` and its protocol from `OTEL_EXPORTER_OTLP_PROTOCOL` (default
`http/protobuf`, read case-insensitively), and a per-signal
`OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_HEADERS` or `_PROTOCOL` wins over the generic one for its
signal. `T3CODE_OTLP_HEADERS` and `T3CODE_OTLP_PROTOCOL` never apply to it. An endpoint that is not
an `http` or `https` URL, a protocol other than `http/protobuf` or `http/json` such as `grpc`, or
headers that are not `key=value` pairs with percent-encoded values turn that signal's export off
with a startup warning, rather than sending it to the Settings endpoint.

Service names are fixed: `t3code-server` for the backend and `t3code-desktop` for the desktop main
process, both in `service.namespace` `t3code`. `OTEL_SERVICE_NAME` and a `service.name` or
`service.namespace` in `OTEL_RESOURCE_ATTRIBUTES` are ignored. Tell installations apart with other
resource attributes, such as `OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=staging`.

Each process reports its own build, not the one it talks to: the server, the desktop main process,
the UI, and the mobile app each carry `t3code.release.channel` (`dev`, `stable`, `nightly`, or
`preview`, from their own version; desktop PR builds count as `preview`, and a server not built by a
release workflow reports `dev`) and `deployment.environment.name` (`development`, `production`, or
`staging` for `preview`). On the server and the desktop main process either key in
`OTEL_RESOURCE_ATTRIBUTES` wins. The UI and mobile app never read that variable: Vercel PR previews
set `VITE_RELEASE_CHANNEL=preview` because their `APP_VERSION` must stay comparable with the
server's, and the mobile app maps its build variant (`development`, `preview`, `production`), or
reports `dev` from a development bundle.

Attributes specific to T3 Code use the `t3code.` prefix. The UI runs as `t3code-web` in both a
browser and the desktop window, since it is the same code, and `t3code.client.surface` is `desktop`
or `web`. The server's `t3code.server.managed_by` is `desktop` when the desktop app launched it and
`standalone` otherwise. The desktop main process reports `t3code.desktop.mode` as `development` or
`packaged` (formerly `service.mode`; dashboards filtering on that key must switch). Node processes
also report the semantic `process.runtime.name`, `process.runtime.version`, and
`process.runtime.description`, and UI traces report `browser.language`, `user_agent.original`, and,
in Chromium, `browser.platform`, `browser.mobile`, and `browser.brands`.

Every resource also carries a `service.instance.id`: random per process for the server and desktop,
per page load for the UI, and the Expo session on mobile. A `service.instance.id` in
`OTEL_RESOURCE_ATTRIBUTES` replaces the generated one on the server and desktop.

If the OTLP URLs are unset, local tracing still works, metrics stay in-process only, and logs stay
on stdout only.

### The Kill Switch

`T3CODE_OTEL_SDK_DISABLED` and `OTEL_SDK_DISABLED` turn off every OTLP export in both the server and
the desktop main process, overriding any endpoint from the environment or Settings. Local trace
files and stdout logs are unaffected.

`T3CODE_OTEL_SDK_DISABLED` wins when set, so `T3CODE_OTEL_SDK_DISABLED=false` re-enables export on a
machine that sets `OTEL_SDK_DISABLED` for everything else. It accepts the usual boolean spellings
(`true`/`false`, `yes`/`no`, `on`/`off`, `1`/`0`, `y`/`n`). `OTEL_SDK_DISABLED` follows the
OpenTelemetry specification and only `true` disables export, so `OTEL_SDK_DISABLED=1` does not.
Values are case-insensitive and trimmed. An unrecognized value is ignored with a startup warning.

`OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, or `OTEL_LOGS_EXPORTER` set to `none` turns off
just that signal, overriding an OTEL endpoint and the Settings endpoint. A `T3CODE_OTLP_*_URL` still
wins for its signal. `otlp` is the default, and any other exporter name, such as `console` or
`prometheus`, is ignored with a startup warning.

### What Is Instrumented Today

Current high-value span and metric boundaries include:

- WebSocket RPC request spans (`ws.rpc.<method>`) and metrics in
  `apps/server/src/observability/RpcInstrumentation.ts`
- startup phases
- orchestration command processing
- provider session and turn operations
- git command execution and git hook events
- terminal session lifecycle
- sqlite query execution, except the statements inside `orchestrationV2.EventSink.write`, which
  its `sql.transaction` span times as one
- event loop stalls (`server.eventLoop.stall`)

### Current Constraints

- logs outside spans are not persisted in the trace file; SSH-managed launch stdout/stderr is still
  captured in its launcher log
- metrics are not snapshotted locally

## Heap Snapshots

To see what a long-running server holds in memory, send it `SIGUSR2`. The server writes a V8 heap
snapshot to its logs dir and logs the path. This works for desktop, a `t3` server started from a terminal, and service installs
on macOS and Linux. Windows has no `SIGUSR2`.

Send the signal to the server pid in `server-runtime.json`, which sits in the server's state dir
next to the `logs` dir. For a dev server or a `--home-dir` launch, use that server's state dir from
[Traces](#traces). Do not send it to the desktop app or the service launcher: a process without the
handler exits on `SIGUSR2`. After a crash the file can keep a stale pid that now belongs to a
different process, so check the pid first.

```bash
pid="$(jq .pid "${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json")"
ps -p "$pid" -o command=
```

If `ps` shows the T3 Code server, send the signal:

```bash
kill -USR2 "$pid"
```

The file is `<logsDir>/server-<pid>-<timestamp>.heapsnapshot`, next to `server.trace.ndjson`. To
open it, use the Memory tab in Chrome DevTools and select Load.

Before you take one:

- The server stops while it writes the file. For a large heap this can take a minute or more.
  Connected clients can reconnect during the pause, and an event loop monitor, if the server has
  one, records the pause as a stall. Send the signal once. A second signal sent during a write
  takes another snapshot after the first one finishes.
- The write needs about as much free memory as the heap uses. On a machine that is already
  swapping, it can make the problem worse or crash the server.
- The file contains everything in server memory, including tokens, secrets, and thread content. Do
  not share it publicly. Delete it when you are done, because storage cleanup does not remove it.

## Netdata host status

Configure Netdata API v3 connections in the **Jones Code server process environment**
to expose host CPU and RAM through authenticated `GET /api/host-status`. The fixed
slots are `vps`, `test`, `mini`, and `home`. The web and desktop header discovers
a gateway with a configured VPS slot among ready registered connections, trying
the primary environment first and then stable environment IDs. It retains that
gateway for the app session until its registration is removed, independently of
the active thread. Disconnects and request failures leave its values unavailable
without selecting another gateway. Requests use the selected environment's
existing HTTP authorization; the client does not receive collector URLs or
tokens or substitute its own machine's resources. Header remounts and tab visibility
changes retain the selected gateway's sample and ten-second polling cadence,
while presented client samples remain valid for ninety seconds across transient
interruptions (and live collector samples remain validated at thirty seconds on
the gateway).

A shared parent collector can serve all mapped nodes. Each shared slot requires
an explicit machine GUID from `/api/v3/nodes`; unmapped slots stay unavailable.
For example, these placeholders configure mappings without adopting a live collector:

```sh
T3CODE_NETDATA_URL=http://127.0.0.1:19999
T3CODE_NETDATA_VPS_NODE='<vps-machine-guid>'
T3CODE_NETDATA_TEST_NODE='<test-machine-guid>'
T3CODE_NETDATA_MINI_NODE='<mini-machine-guid>'
T3CODE_NETDATA_HOME_NODE='<home-machine-guid>'
```

| Variable                                  | Meaning                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `T3CODE_NETDATA_URL`                      | Shared parent base URL reachable from the serving environment.                                            |
| `T3CODE_NETDATA_TOKEN`                    | Optional bearer token for the shared parent, supplied through protected server configuration.             |
| `T3CODE_NETDATA_<ID>_NODE`                | Exact machine GUID for a fixed slot.                                                                      |
| `T3CODE_NETDATA_<ID>_URL`                 | Per-slot endpoint override; without `_NODE`, it must report exactly one node.                             |
| `T3CODE_NETDATA_<ID>_TOKEN`               | Per-slot bearer token. A URL override never inherits the shared token.                                    |
| `T3CODE_NETDATA_<ID>_STORAGE_MOUNT_POINT` | Optional exact filesystem mount; defaults to `/` on Linux and `/System/Volumes/Data`, then `/`, on macOS. |

Tokens authenticate API reads; they are not Netdata streaming keys. Keep collector
configuration out of browser build variables. Changing process launch settings
requires a separately authorized server restart; source changes do not activate
or reconfigure a collector.

The endpoint requires an authenticated session with `orchestration:read` and
returns `cache-control: no-store`. Unconfigured slots return `not_configured`;
invalid data, stale source samples, and upstream failures produce explicit
unavailable states per host. One failed host does not hide the others. The gateway
rejects redirects, URL credentials, unsupported response shapes, and oversized
bodies, with a three-second deadline per host.

Queries select the configured node's GUID and a five-second window aggregated to
one point. Logical CPU count and total RAM come from that node's metadata. CPU
uses `system.cpu` percentage units and the complete macOS or Linux dimension set.
The executing dimensions are summed; idle, iowait, and steal are excluded, and
Linux guest dimensions are counted once. The result is 0–100% of total host CPU
capacity, without dividing by logical core count. Optional `cpuDemandPercent`
queries `system.load/load1` on both Linux and macOS and normalizes it to
`(load1 / logicalCpuCount) * 100`, allowing readings above 100% when runnable
demand exceeds available cores. On Linux, optional `cpuWaitPercent` also reads
`system.cpu_some_pressure` (`some 10`, 0–100%) to report the share of the last
ten seconds with at least one runnable task waiting for a CPU core. Missing,
malformed, or stale demand or wait samples are omitted without dropping CPU or
RAM or aging `sampledAt`.

Occupied RAM remains on the wire for compatibility: total bytes minus native
`system.ram/free` MiB, including reclaimable memory. The optional
`availableMemoryBytes` is collected separately: Linux `mem.available/avail`, or
the macOS collector estimate of free + speculative + inactive + purgeable pages.
Missing or invalid available-memory data leaves CPU usable and available RAM
unavailable; free RAM is never relabeled as available RAM. Every reported byte
value is integral and bounded by total RAM.

Optional storage fields report one exact `disk.space` filesystem on the selected
node, never a sum of mounts or physical disks. Free space is `avail`; total is
`avail + used + reserved_for_root`, including blocks reserved for root.
The gateway validates the returned node, mount label, individual dimension
freshness (up to 15 minutes, accommodating Netdata's `diskspace.plugin`
slow-worker backoff without aging the host's 30-second live `sampledAt`) and
GiB units. Missing, malformed or stale storage leaves the other
metrics available. Mount overrides accept absolute paths using letters, digits,
underscores, dots, slashes and hyphens; pattern syntax is rejected. The Mac
collector must publish a matching chart; source changes cannot enable it.

The header shows compact whole numbers such as `VPS · 24% · 41`: total-host CPU
percentage (switching to normalized demand above 100%, such as `140%`, when
`Math.round(cpuDemandPercent) > 100`) and available RAM in GiB (or swap I/O in
MB/s on macOS). Hover and keyboard focus show one bullet per CPU (including busy
and demand percentages when available), Linux CPU wait (`Xs / 10s (Y%)`),
available/total RAM, Mac swap I/O and free/total main-filesystem storage
reading, with units. Available RAM on macOS remains a collector estimate.
CPU and RAM colors use their unrounded utilization (or overloaded CPU demand
when above 100%), and either can raise the badge background; the RAM color is
not a direct measurement of memory pressure. The breadcrumb receives its natural
width first; complete badges fit into the remaining space in VPS, Test, Mini,
Home order, with hidden badges removed from keyboard focus.

Live collector timestamps older than 30 seconds become unavailable on the gateway
with an explicit diagnostic. The client keeps presented values for 90 seconds across
transient wake or network interruptions, polls every ten seconds while visible,
retries failed polls with bounded backoff (2s, 4s, 10s), hedges stalled gateway
requests after 2 seconds, enforces a 12-second end-to-end client request deadline,
refreshes immediately on focus/online/reconnect recovery, reports failed-refresh
expiry as `upstream_unavailable`, and releases timers and aborts its request on
unmount.

## Host load hold

The start broker holds new agents on an overloaded host. Its Info logs carry the
load, the congestion evidence and the hold mode:

- `host-start-admission.load-held` and `host-start-admission.load-resumed` mark
  the start and end of an overload, in `enforce` and `record` mode.
- `host-start-admission.load-would-hold` is written in `record` mode only, once
  for each agent that started although `enforce` would have made it wait. `band`
  says whether the host was `held`, `slow`, or `open` with recent starts whose
  load had not shown yet.

Load alone overstates demand, so below 250% a hold also needs congestion: CPU or
disk pressure on Linux, busy CPUs on a Mac. Where the `hostdev.slice` cgroup
exists, only that slice's own CPU pressure counts, so a CI burst on the same
machine does not hold agents by itself. A null reading is missing evidence and
counts as congestion, so a host without pressure data is judged by load alone.

On a Mac, `memoryHeld` marks a hold for memory pressure at warning or critical.
It ends once the pressure has been normal for 60 seconds. The level comes from
the resource monitor; while that is not running it is null, and this hold cannot
start.

After a hold, waiting agents start one every 15 seconds, with a new reading each
time. Nothing is sampled in the background. A reading is taken when an agent
wants to start or someone looks at the hold, at most every five seconds, so
quiet logs do not prove a quiet host.

A held agent never starts because it waited long enough. If other work keeps the
host above the resume line, new agents wait for as long as that lasts.

## Mac laptop launch admission

On a server identified as a Mac laptop, look for `launch-admission.laptop-shadow`
in the server's Info logs. Settings and MCP reads of host admission can produce
one observation every five seconds. No reader means no observations. The server
uses the latest local pressure sample and the broker's trailing swap average.
The pressure stream runs only while subscribed, and its first CPU reading needs
a second sample to measure utilization.

Count `wouldHold: true` among observations with a known result to see when
the proposed policy would leave no room in an open worker batch. Both remaining
counts allow for starts already used and existing holds. A null result means
insufficient evidence, including a swap average rounded to the threshold.
Report unknowns separately. These are snapshots of capacity. They cannot tell
how many launches would actually have waited, and `activeStarts` counts
in-flight starts only. No session count or limit is inferred. The comparison
never changes admission or placement.
