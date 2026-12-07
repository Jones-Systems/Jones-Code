// Real same-source negative control: default single reader and the identical
// native algorithms run in this main process, as before worker offload.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import {
  qualificationContent,
  qualificationVariant,
  qualificationResidentOrder,
  qualificationFixture,
  qualificationFixtureId,
} from "../../../apps/server/src/jones/serverParallelism/qualificationFixture.ts";
import { make } from "../../../apps/server/src/jones/workspace/nativeSearchRuntime.ts";
import { nativeSearchProbeTestLayer } from "../../../apps/server/src/jones/serverParallelism/nativeWorkspace.testkit.ts";
import * as VcsProcess from "../../../apps/server/src/vcs/VcsProcess.ts";
import { percentiles } from "../../../apps/server/src/jones/serverParallelism/combinedQualification.ts";
import {
  makeWriterPacing,
  writerCoverage,
} from "../../../apps/server/src/jones/serverParallelism/writerPacing.ts";
import { syncFixture } from "../../../apps/server/src/jones/serverParallelism/fixtureSync.ts";
import { startPeriodicObserver } from "../../../apps/server/src/jones/serverParallelism/observerSymmetry.ts";
import { periodicResourceGapMs } from "../../../apps/server/src/jones/serverParallelism/diagnosticObservation.ts";
import { sampleProcesses } from "../../../apps/server/src/jones/serverParallelism/resourceSamples.ts";
import { runnerMacHelper, startMacResourceSampler } from "./macos-resource-sampler.mjs";
const [output, profile, mode, ...extra] = process.argv.slice(2);
const capped = mode === "bounded-churn";
if (
  !NodePath.isAbsolute(output ?? "") ||
  !["laptop", "vps"].includes(profile) ||
  (mode !== undefined && !capped) ||
  extra.length > 0
)
  throw new Error("baseline.mjs <absolute output> <laptop|vps> [bounded-churn]");
const schema = capped
  ? "jones.server-parallelism.bounded-churn/v1"
  : "jones.server-parallelism.baseline/v1";
const count = profile === "vps" ? 3 : 2,
  acquisitions = 500,
  files = 512;
const writerTiming = NodeDiagnosticsChannel.channel("jones:server-parallelism:writer-timing");
const traceWriter = writerTiming.hasSubscribers;
const scratch = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-sp-baseline-")),
);
const scope = await Effect.runPromise(Scope.make());
const runtimes = new Map(),
  finderScopes = new Map(),
  keys = [],
  windows = [],
  churnWindows = [],
  cappedChurnWindows = [];
const capacity = 4 * count;
// Per-key LRU at the candidate's total cap. The diagnostic mode evicts throughout;
// the standard baseline evicts only during its matched-residency churn windows.
let evicting = capped;
let nativeScopeClosed = false,
  opens = 0,
  evictions = 0,
  phase = "fixture",
  fixtureSync,
  observer,
  observerSummary,
  macSampler,
  macSamplerExit,
  report;
const controller = new AbortController(),
  stop = () => controller.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
const execute = (work) => Effect.runPromise(work, { signal: controller.signal });
const runtime = async (key) => {
  const resident = runtimes.get(key);
  if (resident) {
    // Map order is the LRU order; keep it current even while not evicting.
    runtimes.delete(key);
    runtimes.set(key, resident);
    return resident;
  }

  if (evicting)
    while (runtimes.size >= capacity) {
      const oldest = runtimes.keys().next().value;
      await Effect.runPromise(Scope.close(finderScopes.get(oldest), Exit.void));
      finderScopes.delete(oldest);
      runtimes.delete(oldest);
      evictions++;
    }
  const finderScope = await Effect.runPromise(Scope.fork(scope));
  finderScopes.set(key, finderScope);
  const finder = await execute(
    make(key.cwd, key.variant).pipe(
      Effect.provide(nativeSearchProbeTestLayer(key.cwd).pipe(Layer.provide(VcsProcess.layer))),
      Effect.provide(NodeServices.layer),
      Effect.provideService(Scope.Scope, finderScope),
    ),
  );
  runtimes.set(key, finder);
  opens++;
  return finder;
};
const request = async (key) => {
  const native = await runtime(key);
  const result = await execute(
    key.variant === "content"
      ? native.searchContents({
          query: "needle",
          limit: 32,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        })
      : native.search("file", 32),
  );
  if ((result.entries ?? result.matches).length === 0)
    throw new Error("Baseline performed no useful native work");
  if (key.variant === "content") {
    const absent = await execute(
      native.searchContents({
        query: qualificationFixture.zeroMatchQuery,
        limit: 32,
        caseSensitive: true,
        wholeWord: false,
        useRegex: qualificationFixture.zeroMatchUseRegex,
      }),
    );
    if (absent.matches.length !== 0 || absent.truncated || absent.regexFallbackError !== undefined)
      throw new Error("Baseline zero-match traversal failed or fell back");
  }
};
const churn = async (workingSet, label) => {
  phase = `${label}-${workingSet}`;
  const started = performance.now(),
    opensBefore = opens,
    evictionsBefore = evictions,
    latency = [],
    passDurationsMs = [];
  for (let round = 0; round < 3; round++) {
    const passStarted = performance.now();
    for (const key of keys.slice(0, workingSet)) {
      const begin = performance.now();
      await request(key);
      const changed = NodePath.join(key.cwd, "churn.txt"),
        moved = NodePath.join(key.cwd, "renamed.txt");
      await NodeFSP.writeFile(changed, "needle churn\n".repeat(128));
      await NodeFSP.rename(changed, moved);
      await NodeFSP.mkdir(NodePath.join(key.cwd, "ignored"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(key.cwd, "ignored", "hidden.txt"), "needle ignored");
      await execute((await runtime(key)).refresh());
      await NodeFSP.rm(moved);
      latency.push(performance.now() - begin);
    }
    for (const hot of keys.slice(0, count)) await request(hot);
    passDurationsMs.push(performance.now() - passStarted);
  }
  return {
    workingSet,
    durationMs: performance.now() - started,
    latency: percentiles(latency),
    // Raw material for the report-only statistic forms (comparisonForms).
    latencySamplesMs: latency,
    passDurationsMs,
    opens: opens - opensBefore,
    evictions: evictions - evictionsBefore,
  };
};
try {
  // Same sampler and cadence as the candidate's periodic observer (macOS: its helper process).
  if (process.env.JONES_SP_MAC_RESOURCE_SAMPLER === "1")
    macSampler = await startMacResourceSampler(
      await runnerMacHelper("jones-macos-resource-sampler"),
    );
  observer = startPeriodicObserver({
    sample: macSampler ? (pids) => macSampler.sample(pids) : (pids) => sampleProcesses(pids),
    pids: [process.pid],
    // The candidate parent reads itself and N children per tick; its macOS helper takes all in one exchange.
    reads: macSampler ? 1 : count + 1,
    gapMs: periodicResourceGapMs,
    phase: () => phase,
  });
  for (let index = 0; index < 8 * count; index++) {
    const cwd = NodePath.join(scratch, `workspace-${index}`);
    await NodeFSP.mkdir(cwd);
    await NodeFSP.writeFile(NodePath.join(cwd, ".gitignore"), "ignored/\n");
    const content = qualificationContent(index);
    for (let file = 0; file < files; file++)
      await NodeFSP.writeFile(NodePath.join(cwd, `file-${file}.txt`), content);
    keys.push({ cwd, variant: qualificationVariant(index) });
  }
  // The candidate flushes its fixture at the same point, before any measured window.
  fixtureSync = await syncFixture(scratch);
  phase = "cold-all-resident";
  for (const key of qualificationResidentOrder(count)) await runtime(keys[key]);
  for (let window = 0; window < 3; window++) {
    phase = `steady-${window}`;
    const databaseName = `baseline-${window}.sqlite`;
    const pacing = makeWriterPacing(count);
    let computeSpan, writerSpan;
    const writer = [],
      control = [],
      loop = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    try {
      const sqlWork = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE synthetic_load(id INTEGER PRIMARY KEY, value TEXT)`;
        yield* Effect.all(
          [
            Effect.promise(async () => {
              const start = performance.now();
              try {
                for (let round = 0; round < acquisitions; round++) {
                  for (let lane = 0; lane < count; lane++) {
                    await request(keys[lane * 4 + (round % 4)]);
                    pacing.advance();
                  }
                }
              } finally {
                computeSpan = { start, end: performance.now() };
                pacing.finish();
              }
            }),
            Effect.forEach(
              Array.from({ length: acquisitions }),
              () =>
                sql`SELECT COUNT(*) FROM synthetic_load`.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.andThen(Effect.yieldNow),
                ),
              { concurrency: count * 2, discard: true },
            ),
            Effect.forEach(
              Array.from({ length: acquisitions }),
              (_, index) =>
                Effect.gen(function* () {
                  yield* Effect.promise(() => pacing.until(index));
                  const start = performance.now();
                  if (traceWriter) writerTiming.publish({ databaseName, index, start });
                  yield* sql.withTransaction(
                    sql`INSERT INTO synthetic_load(value) VALUES (${String(index)})`,
                  );
                  const end = performance.now();
                  if (traceWriter) writerTiming.publish({ databaseName, index, end });
                  writer.push(end - start);
                  writerSpan = { start: writerSpan?.start ?? start, end };
                  yield* Effect.yieldNow;
                }),
              { discard: true },
            ),
            Effect.forEach(
              Array.from({ length: acquisitions }),
              () =>
                Effect.gen(function* () {
                  const start = performance.now();
                  yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
                  control.push(performance.now() - start);
                  yield* Effect.yieldNow;
                }),
              { discard: true },
            ),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({
            filename: NodePath.join(scratch, databaseName),
            checkpointWorker: true,
            readerFailureMode: "fail",
          }),
        ),
        Effect.provide(NodeServices.layer),
      );
      await execute(sqlWork);
      windows.push({
        writer: percentiles(writer),
        writerSamplesMs: writer,
        writerPacing: {
          paced: true,
          computeProgress: pacing.progress(),
          ...writerCoverage(computeSpan, writerSpan),
        },
        control: percentiles(control),
        loop: { p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
      });
    } finally {
      loop.disable();
    }
  }
  // Matched residency first, at the candidate's churn position after its steady
  // windows (the candidate runs its serialized negative control in between):
  // per-key LRU at the candidate's 4N cap. The uncapped windows follow without
  // eviction, so their first pass re-opens the indexes the capped windows evicted.
  evicting = true;
  for (const workingSet of [4 * count + 1, 8 * count])
    cappedChurnWindows.push(await churn(workingSet, "churn-capped"));
  evicting = capped;
  if (capped) churnWindows.push(...cappedChurnWindows);
  else
    for (const workingSet of [4 * count + 1, 8 * count])
      churnWindows.push(await churn(workingSet, "churn-uncapped"));
  phase = "shutdown";
  // Medians across repeated windows avoid selecting the slowest baseline as the target.
  const median = (values) => [...values].sort((a, b) => a - b)[1];
  report = {
    schema,
    ...(capped ? { eligible: false, capacity, evictionPolicy: "per-key-lru" } : {}),
    fixtureId: qualificationFixtureId,
    outcome: "passed",
    source: process.env.JONES_SP_SOURCE_SHA,
    profile,
    count,
    files,
    acquisitions,
    windows,
    churnWindows,
    cappedChurnWindows,
    cappedChurn: { capacity, evictionPolicy: "per-key-lru", comparator: true },
    fixtureSync,
    writerPacing: "compute-progress",
    readerCount: 1,
    computePlacement: "main-thread",
    writer: {
      p95: median(windows.map((w) => w.writer.p95)),
      p99: median(windows.map((w) => w.writer.p99)),
    },
    loop: { p99: median(windows.map((w) => w.loop.p99)) },
    // Report-only: all transactions pooled across the windows (comparisonForms "pooled").
    writerPooled: percentiles(windows.flatMap((w) => w.writerSamplesMs)),
    meaning: capped
      ? "Diagnostic only: same main-process workload with per-key LRU at the candidate's total residency cap; worker cohort rotation follows a different eviction policy"
      : "Same candidate algorithms/native patch; serial main-process execution and default single-reader baseline, not a historical Git build. cappedChurnWindows (per-key LRU at the candidate's total cap) are the churn comparator; churnWindows run afterwards without eviction (their first pass re-opens indexes the capped windows evicted) and are not a comparator",
  };
} catch (cause) {
  report = {
    schema,
    ...(capped ? { eligible: false, capacity, evictionPolicy: "per-key-lru" } : {}),
    fixtureId: qualificationFixtureId,
    outcome: "failed",
    source: process.env.JONES_SP_SOURCE_SHA,
    profile,
    scratch,
    windows,
    churnWindows,
    cappedChurnWindows,
    error: String(cause),
  };
  process.exitCode = 1;
} finally {
  try {
    observerSummary = await observer?.stop();
  } catch (cause) {
    report = { ...report, outcome: "failed", observerError: String(cause) };
    process.exitCode = 1;
  }
  try {
    macSamplerExit = await macSampler?.close();
  } catch (cause) {
    report = { ...report, outcome: "failed", macSamplerError: String(cause) };
    process.exitCode = 1;
  }
  try {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    nativeScopeClosed = true;
  } catch (cause) {
    report = { ...report, outcome: "failed", cleanupError: String(cause) };
    process.exitCode = 1;
  } finally {
    await NodeFSP.writeFile(
      output,
      JSON.stringify(
        {
          ...report,
          observer:
            observerSummary || macSamplerExit
              ? {
                  method: macSampler ? "macos-proc-info-helper" : "process-sampler",
                  ...observerSummary,
                  ...(macSamplerExit ? { exit: macSamplerExit } : {}),
                }
              : null,
          scratch,
          nativeScopeClosed,
          cleanupProved: false,
          cleanupOwner: "CI parent after captured process exit",
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    // Scope close cannot prove native-tail retirement. The captured CI parent
    // removes this exact root only after observing this process close.
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
