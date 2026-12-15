// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Qualified synthetic harness owns every workspace, journal and captured child.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as SearchGitProbe from "../workspace/SearchGitProbe.ts";
import { searchProbePort, type SearchProbePort } from "../serverCompute/searchProbeBinding.ts";
import { CapturedSampling, untilSamplingAbort } from "./capturedSampling.ts";
import {
  qualificationContent,
  qualificationVariant,
  qualificationResidentOrder,
  qualificationFixture,
  qualificationFixtureId,
  assertBalancedCohorts,
} from "./qualificationFixture.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeTimersPromises from "node:timers/promises";
import { ComputeSupervisor } from "../serverCompute/supervisor.ts";
import { GenerationJournal } from "../serverCompute/journal.ts";
import {
  qualificationRetentionComplete,
  qualificationStream,
  qualificationWorkload,
} from "./qualificationRetention.ts";
import {
  NativeGenerationEvidence,
  PopulationSampling,
  finalizeNativeGenerationEvidence,
  type EvidenceGeneration,
} from "./nativeGenerationEvidence.ts";
import { observeSafely } from "./observations.ts";
import {
  diagnosticError,
  observerModes,
  periodicResourceGapMs,
  type ObserverMode,
  type DiagnosticCpu,
  type DiagnosticEvent,
  type DiagnosticIdentity,
  type DiagnosticSink,
} from "./diagnosticObservation.ts";
import { isKey, type Request } from "../serverCompute/protocol.ts";
import { ProcessSlot, withComputeChildOperations } from "../serverCompute/processSlot.ts";
import type { ComputeChild } from "../serverCompute/processSlot.ts";
import { isComputeFailure } from "../serverCompute/failure.ts";
import { evaluateNativeThreadBudget } from "./nativeThreadBudget.ts";
import { makeMacNativePoolCensus } from "./macosNativePoolCensus.ts";
import type { WorkerCommand } from "../serverCompute/workerCommand.ts";
import type { LogicalFinderHandle } from "./computeContract.ts";
import type { ComputeObservation } from "./observations.ts";
import {
  sampleProcesses,
  sampleCpuStats,
  type CpuStatReceipt,
  processResourceSample,
  resourcePredicates,
  sampleMacPerformanceCores,
  sampleNativePools,
  type ProcessResourceSample,
} from "./resourceSamples.ts";
import {
  combinedReaderWriterWindow,
  percentiles,
  summarizeComputeObservations,
} from "./combinedQualification.ts";
import {
  comparativePredicates,
  comparisonForms,
  splitComparativePredicates,
  type ComparisonChurnWindow,
} from "./qualificationComparison.ts";
import { makeWriterPacing } from "./writerPacing.ts";
import { syncFixture } from "./fixtureSync.ts";
import { observerDuty } from "./observerSymmetry.ts";

export interface NativeQualificationOptions {
  readonly count: 2 | 3;
  readonly directory: string;
  readonly command: WorkerCommand;
  readonly filesPerKey?: number;
  readonly acquisitionsPerWindow?: number;
  readonly windows?: number;
  readonly baselineWriterP99Ms?: number;
  readonly baselineWriterP95Ms?: number;
  readonly baselineLoopP99Ms?: number;
  readonly baselineChurn?: readonly ComparisonChurnWindow[];
  /** Baseline per-window writer samples; only the report-only pooled form reads them. */
  readonly baselineWriterSamplesMs?: readonly (readonly number[] | undefined)[];
  readonly diagnostic?: {
    readonly mode: ObserverMode;
    readonly sink: DiagnosticSink;
  };
  readonly sample?: typeof sampleProcesses;
  readonly macNativePoolCensus?: string;
  readonly signal?: AbortSignal;
  readonly onShutdown?: () => void;
  readonly onProductiveOverlap?: (pids: readonly number[]) => void;
}

/** Runs real pinned finders in N productive children; no timer/fake CPU workers.
 * Failure to observe productive overlap is an explicit failed predicate.
 */
export function withNativeSearchProbePort<A>(
  run: (port: SearchProbePort) => Promise<A>,
): Promise<A> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* SearchGitProbe.make;
        // The caller's rejection is not an Effect-domain failure: runPromise rethrows
        // the squashed defect, so callers observe the original rejection unchanged.
        return yield* Effect.promise(() => run(searchProbePort(service)));
      }),
    ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
}
export function runNativeQualification(
  options: NativeQualificationOptions,
  probes?: SearchProbePort,
) {
  return probes === undefined
    ? withNativeSearchProbePort((captured) => runWithSearchProbe(options, captured))
    : runWithSearchProbe(options, probes);
}
async function runWithSearchProbe(options: NativeQualificationOptions, probes: SearchProbePort) {
  const { count, directory, command } = options;
  // Admission precedes fixture creation, journal acquisition and every external collector.
  const workload = qualificationWorkload(options);
  const { windows, acquisitions, files } = workload;
  if (
    options.diagnostic &&
    (observerModes[options.diagnostic.mode]?.platform !== HostProcess.Platform.defaultValue() ||
      count !== 2 ||
      windows !== 3 ||
      acquisitions !== 500 ||
      files !== 512)
  )
    throw new Error("Diagnostic requires its selected host platform and source N2/W3/A500/F512");
  const resourceGapMs = options.diagnostic
    ? observerModes[options.diagnostic.mode].resourceGapMs
    : periodicResourceGapMs;
  await NodeFSP.mkdir(directory, { recursive: false, mode: 0o700 });
  const observationStream = qualificationStream<ComputeObservation>(
    workload.capacities.observations,
  );
  const observations = observationStream.rows;
  const observe = (event: ComputeObservation) => observationStream.append(event);
  const captured = new Map<number, ComputeChild>();
  const generations: EvidenceGeneration[] = [];
  const keyNeedles = new Map<string, string>();
  const macPerformanceCores = await sampleMacPerformanceCores();
  const active = new Map<number, number>();
  const keySlots = new Map<string, number>();
  const keyBindings = new Map<string, { pid: number; token: Request["token"] }>();
  const sampling = new WeakMap<EvidenceGeneration, CapturedSampling>();
  const keyIdentity = (cwd: string, variant: string) => JSON.stringify([cwd, variant]);
  type ResourceRow = {
    at: number;
    finishedAt: number;
    readId?: number;
    phase: string;
    sample: ProcessResourceSample;
    active: number[];
    generations: { pid: number; bootstrap: ComputeChild["bootstrap"] }[];
  };
  const resourceStream = qualificationStream<ResourceRow>(workload.capacities.resources);
  const resources = resourceStream.rows;
  const executionStream = qualificationStream<{
    pid: number;
    phase: string;
    start: number;
    end: number;
  }>(workload.capacities.executions);
  const executions = executionStream.rows;
  let stopped = false,
    samplerFailure = false;
  let productiveOverlapSamples = 0,
    rotations = 0,
    coldReopens = 0;
  let phase = "fixture";
  const diagnosticSink = observeSafely(options.diagnostic?.sink);
  const emit = (
    event: Extract<DiagnosticEvent, { kind: "qualification" }>["event"],
    identity: DiagnosticIdentity = {},
    detail: {
      cpu?: DiagnosticCpu;
      raw?: string;
      timing?: import("./observations.ts").ComputeRequestTiming;
      loop?: { p99Ms: number; maxMs: number };
    } = {},
    eventPhase = phase,
  ) => {
    if (options.diagnostic)
      diagnosticSink({
        kind: "qualification",
        event,
        atMs: performance.now(),
        phase: eventPhase,
        ...identity,
        ...detail,
      });
  };
  const cpuSnapshot = () => ({ process: process.cpuUsage(), thread: process.threadCpuUsage() });
  let phaseCpu = options.diagnostic ? cpuSnapshot() : undefined;
  const finishPhase = () => {
    if (phaseCpu)
      emit(
        "phase-end",
        {},
        {
          cpu: {
            process: process.cpuUsage(phaseCpu.process),
            thread: process.threadCpuUsage(phaseCpu.thread),
          },
        },
      );
  };
  const setPhase = (next: string) => {
    finishPhase();
    phase = next;
    if (options.diagnostic) phaseCpu = cpuSnapshot();
    emit("phase-begin");
  };
  emit("phase-begin");
  const measurementStarted = performance.now();
  const parentCpuStart = process.cpuUsage(),
    mainThreadCpuStart = process.threadCpuUsage();
  const requestMs: number[] = [];
  const cpuResourceStream = qualificationStream<{
    readId: number;
    atMs: number;
    finishedAtMs: number;
    phase: string;
    sample: CpuStatReceipt;
    generations: ResourceRow["generations"];
  }>(workload.capacities.resources);
  let resourceReadId = 0;
  const pendingDiagnosticReads = new Set<Promise<void>>();
  const trackPending = (pending: Promise<unknown>) => {
    const settled = pending.then(
      () => {},
      () => {},
    );
    pendingDiagnosticReads.add(settled);
    void settled.then(() => pendingDiagnosticReads.delete(settled));
  };
  const journalIdentity = (
    slotId: number,
    slotGeneration: number,
    nonce: string,
    pid?: number,
  ): DiagnosticIdentity => ({
    ...(pid === undefined ? {} : { pid }),
    bootstrap: {
      version: 1,
      build: command.build,
      authorityId: journal.claim.authorityId,
      slotId,
      slotGeneration,
      nonce,
    },
  });
  const population = new PopulationSampling();
  const populationTiming = () => ({
    admitted: 0,
    uncoordinated: 0,
    totalWaitMs: 0,
    maxWaitMs: 0,
    totalHoldMs: 0,
    maxHoldMs: 0,
  });
  const populationSampling = {
    start: populationTiming(),
    exit: populationTiming(),
    journalRetirement: populationTiming(),
  };
  const acquirePopulationTransition = async (kind: keyof typeof populationSampling) => {
    const timing = populationSampling[kind];
    const requestedAt = performance.now();
    let release: () => void;
    try {
      release = await population.acquire(options.signal);
    } catch (cause) {
      if (!options.signal?.aborted) throw cause;
      // Cancellation must still reap exact captures and retire their journal rows.
      samplerFailure = true;
      timing.uncoordinated++;
      return () => {};
    }
    const acquiredAt = performance.now();
    const waitMs = acquiredAt - requestedAt;
    timing.admitted++;
    timing.totalWaitMs += waitMs;
    timing.maxWaitMs = Math.max(timing.maxWaitMs, waitMs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const holdMs = performance.now() - acquiredAt;
      timing.totalHoldMs += holdMs;
      timing.maxHoldMs = Math.max(timing.maxHoldMs, holdMs);
      release();
    };
  };
  const journal = await GenerationJournal.acquire(NodePath.join(directory, "journal"), count);
  const supervisor = new ComputeSupervisor({
    count,
    build: command.build,
    journal: {
      claim: journal.claim,
      reserve: async (slot, generation, nonce) => {
        const identity = journalIdentity(slot, generation, nonce);
        emit("reserve-begin", identity);
        try {
          await journal.reserve(slot, generation, nonce);
          emit("reserve-end", identity);
        } catch (cause) {
          emit("reserve-error", identity, diagnosticError(cause));
          throw cause;
        }
      },
      registered: async (slot, generation, nonce, pid) => {
        const identity = journalIdentity(slot, generation, nonce, pid);
        emit("register-begin", identity);
        try {
          await journal.registered(slot, generation, nonce, pid);
          emit("register-end", identity);
        } catch (cause) {
          emit("register-error", identity, diagnosticError(cause));
          throw cause;
        }
      },
      release: journal.release.bind(journal),
      retired: async (slot, generation, nonce, pid) => {
        const release = await acquirePopulationTransition("journalRetirement");
        try {
          const identity = journalIdentity(slot, generation, nonce, pid);
          emit("retired-begin", identity);
          try {
            await journal.retired(slot, generation, nonce, pid);
            emit("retired-end", identity);
          } catch (cause) {
            emit("retired-error", identity, diagnosticError(cause));
            throw cause;
          }
          const record = generations.find(
            (item) =>
              item.pid === pid &&
              item.bootstrap.slotId === slot &&
              item.bootstrap.slotGeneration === generation &&
              item.bootstrap.nonce === nonce,
          );
          if (record) record.journalRetiredAt = performance.now();
          // Keep charging/auditing the old generation until durable retirement, after captured exit.
          captured.delete(pid);
        } finally {
          release();
        }
      },
    },
    observe,
    start: async (boot, register, onExit) => {
      const release = await acquirePopulationTransition("start");
      const record: EvidenceGeneration = {
        bootstrap: Object.freeze({ ...boot }),
        startedAt: performance.now(),
        nativePools: [],
        basisGrepAttempted: false,
        poolReads: [],
        faulted: false,
      };
      generations.push(record);
      sampling.set(record, new CapturedSampling());
      let child: ProcessSlot;
      try {
        child = await ProcessSlot.start(
          command,
          boot,
          async (pid) => {
            record.pid = pid;
            await register(pid);
          },
          (cause) => {
            // ProcessSlot also notifies on an intentionally requested exit.
            // Only a prior independent fault invalidates historical evidence;
            // retirement itself closes new reads and still needs captured exit.
            if (record.retirementStartedAt === undefined) record.faulted = true;
            onExit(cause);
          },
          observe,
          (startingChild) => {
            record.pid = startingChild.pid;
            captured.set(startingChild.pid, startingChild);
            // Capture binds the synchronous spawn before startup I/O begins.
            release();
          },
          options.diagnostic ? (event) => diagnosticSink({ ...event, phase }) : undefined,
          probes,
        );
      } catch (cause) {
        const failedChild = record.pid === undefined ? undefined : captured.get(record.pid);
        if (failedChild?.bootstrap.nonce === record.bootstrap.nonce)
          record.runtimeMetadata = failedChild.runtimeMetadata;
        if (
          isComputeFailure(cause) &&
          cause.reason === "unavailable" &&
          typeof cause.cause === "object" &&
          cause.cause !== null &&
          "retiredPid" in cause.cause &&
          typeof cause.cause.retiredPid === "number"
        ) {
          record.pid = cause.cause.retiredPid;
          record.exitCapturedAt = performance.now();
        }
        samplerFailure = true;
        throw cause;
      } finally {
        release();
      }
      record.runtimeMetadata = child.runtimeMetadata;
      if (boot.slotGeneration > 1) rotations++;
      captured.set(child.pid, child);
      return withComputeChildOperations(child, {
        request: async (request, signal, observeTiming) => {
          if (request.operation === "open") {
            coldReopens++;
            if (isKey(request.input)) {
              keyBindings.set(keyIdentity(request.input.cwd, request.input.variant), {
                pid: child.pid,
                token: Object.freeze({ ...request.token }),
              });
              keySlots.set(
                keyIdentity(request.input.cwd, request.input.variant),
                request.token.slotId,
              );
              const key = /^workspace-([0-9]+)$/.exec(NodePath.basename(request.input.cwd));
              if (key && NodePath.dirname(request.input.cwd) === directory)
                keyNeedles.set(request.token.keyId, `needle-${key[1]} alpha beta`);
            }
          }
          const requestPhase = phase;
          const identity: DiagnosticIdentity = {
            pid: child.pid,
            bootstrap: record.bootstrap,
            requestId: request.requestId,
            operation: request.operation,
            token: Object.freeze({ ...request.token }),
            role:
              request.operation === "search"
                ? "path"
                : request.operation === "searchContents"
                  ? typeof request.input === "object" &&
                    request.input !== null &&
                    "query" in request.input &&
                    request.input.query === qualificationFixture.zeroMatchQuery
                    ? "absent-grep"
                    : "positive-grep"
                  : "other",
          };
          emit("request-begin", identity, {}, requestPhase);
          const data = !["open", "close", "status"].includes(request.operation);
          if (data) active.set(child.pid, (active.get(child.pid) ?? 0) + 1);
          const start = performance.now();
          try {
            const result = await child.request(request, signal, (timing) => {
              observeTiming?.(timing);
              if (
                data &&
                timing.worker &&
                timing.delivery &&
                timing.worker.executionOutcome === "ok"
              ) {
                executionStream.append({
                  pid: child.pid,
                  phase,
                  start: timing.worker.executionStartedMs + timing.delivery.offsetUpperMs,
                  end: timing.worker.executionCompletedMs + timing.delivery.offsetLowerMs,
                });
              }
              emit(
                "request-timing",
                identity,
                {
                  timing: {
                    ...timing,
                    ...(timing.worker ? { worker: { ...timing.worker } } : {}),
                    ...(timing.delivery ? { delivery: { ...timing.delivery } } : {}),
                  },
                },
                requestPhase,
              );
            });
            generationEvidence.completed(
              record,
              request,
              result,
              keyNeedles.get(request.token.keyId),
            );
            emit("request-end", identity, {}, requestPhase);
            return result;
          } catch (cause) {
            emit("request-error", identity, diagnosticError(cause), requestPhase);
            throw cause;
          } finally {
            if (data) {
              active.set(child.pid, (active.get(child.pid) ?? 1) - 1);
              requestMs.push(performance.now() - start);
            }
          }
        },
        retire: async () => {
          // Take the last-live sample before excluding this generation from future reads.
          if (!options.signal?.aborted) {
            try {
              await generationEvidence.checkpoint(record, "before-retirement");
              await untilSamplingAbort(sampleResources(), options.signal);
            } catch {
              samplerFailure = true;
            }
          }
          const release = await acquirePopulationTransition("exit");
          try {
            try {
              await sampling.get(record)!.closeAndDrain(options.signal);
            } catch {
              samplerFailure = true;
            }
            record.retirementStartedAt = performance.now();
            const identity = { pid: child.pid, bootstrap: record.bootstrap };
            emit("retire-begin", identity);
            try {
              await child.retire();
              emit("retire-resolved", identity);
            } catch (cause) {
              emit("retire-error", identity, diagnosticError(cause));
              throw cause;
            }
            record.exitCapturedAt = performance.now();
            active.delete(child.pid);
          } finally {
            release();
          }
        },
      });
    },
  });
  const keys: LogicalFinderHandle[] = [];
  const monitor = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
  monitor.enable();
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const deadline = setTimeout(abort, workload.workloadMs);
  const samplingController = new AbortController();
  let previous: ResourceRow | undefined;
  let resourceTail = Promise.resolve();
  const sampleResources = (periodic = false) => {
    const work = population.acquire().then(async (release) => {
      try {
        await collectResources(periodic);
      } finally {
        release();
      }
    });
    resourceTail = work;
    return work;
  };
  const macCensus = options.macNativePoolCensus
    ? makeMacNativePoolCensus(options.macNativePoolCensus)
    : undefined;
  const generationEvidence = new NativeGenerationEvidence({
    captured,
    now: () => performance.now(),
    pools: macCensus?.sample ?? sampleNativePools,
    resources: sampleResources,
    method:
      HostProcess.Platform.defaultValue() === "linux" ? "linux-proc-task-comm" : "macos-sample",
    signal: controller.signal,
  });
  const phaseCheckpoint = async () => {
    emit("checkpoint-begin");
    try {
      for (const record of generations.filter((item) => item.exitCapturedAt === undefined))
        await generationEvidence.checkpoint(record, phase);
      await sampleResources();
    } finally {
      emit("checkpoint-end");
    }
  };
  async function collectResources(periodic: boolean) {
    const before = new Set([...active].filter(([, jobs]) => jobs > 0).map(([pid]) => pid));
    const releases: Array<() => void> = [];
    const subjects = generations.filter((record) => {
      if (record.pid === undefined || record.exitCapturedAt !== undefined) return false;
      const release = sampling.get(record)!.acquire();
      if (release === undefined) return false;
      releases.push(release);
      return true;
    });
    const pendingReads = new Set<Promise<unknown>>();
    const trackRead = (pending: Promise<unknown>) => {
      const settled = pending.then(
        () => {},
        () => {},
      );
      pendingReads.add(settled);
      void settled.then(() => pendingReads.delete(settled));
    };
    const bindings = subjects.map((record) => ({
      pid: record.pid!,
      bootstrap: record.bootstrap,
    }));
    const requested = [process.pid, ...bindings.map((record) => record.pid)],
      at = performance.now(),
      sampledPhase = phase;
    const readId = ++resourceReadId;
    const diagnostic = options.diagnostic
      ? {
          sink: diagnosticSink,
          readId,
          phase: sampledPhase,
          trackPending,
          identities: new Map(bindings.map((binding) => [binding.pid, binding])),
        }
      : undefined;
    const cpuStart = diagnostic ? cpuSnapshot() : undefined;
    if (diagnostic)
      diagnosticSink({
        kind: "resource",
        stage: "batch",
        edge: "begin",
        periodic,
        readId,
        phase: sampledPhase,
        atMs: at,
      });
    let sample: ProcessResourceSample;
    try {
      if (options.diagnostic?.mode === "cpu-stat-only") {
        const cpu = await sampleCpuStats(requested, diagnostic);
        cpuResourceStream.append({
          readId,
          atMs: at,
          finishedAtMs: performance.now(),
          phase: sampledPhase,
          sample: cpu,
          generations: bindings,
        });
        sample = processResourceSample(
          requested,
          [],
          ["diagnostic-cpu-stat-only:resource-fields-unavailable"],
        );
      } else sample = await (options.sample ?? sampleProcesses)(requested, diagnostic, trackRead);
    } catch (cause) {
      if (diagnostic)
        diagnosticSink({
          kind: "resource",
          stage: "batch",
          edge: "error",
          readId,
          phase: sampledPhase,
          atMs: performance.now(),
          ...diagnosticError(cause),
        });
      sample = processResourceSample(requested, [], ["sampler-threw"]);
    } finally {
      if (pendingReads.size === 0) {
        for (const release of releases) release();
      } else {
        const drained = Promise.all(pendingReads).then(() => {
          for (const release of releases) release();
        });
        await untilSamplingAbort(drained, options.signal);
      }
      if (diagnostic && cpuStart)
        diagnosticSink({
          kind: "resource",
          stage: "batch",
          edge: "end",
          readId,
          phase: sampledPhase,
          atMs: performance.now(),
          cpu: {
            process: process.cpuUsage(cpuStart.process),
            thread: process.threadCpuUsage(cpuStart.thread),
          },
        });
    }
    if (
      sample.status !== "complete" ||
      sample.requestedPids.length !== requested.length ||
      requested.some((pid) => !sample.requestedPids.includes(pid))
    )
      samplerFailure = true;
    const stillActive = [...before].filter((pid) => (active.get(pid) ?? 0) > 0);
    resourceStream.append({
      ...(diagnostic ? { readId } : {}),
      at,
      finishedAt: performance.now(),
      phase: sampledPhase,
      sample,
      active: stillActive,
      generations: bindings,
    });
    // A live receipt is only a parent-loss trigger. Final productive acceptance
    // additionally requires worker execution intervals and positive CPU deltas.
    if (
      sample.status === "complete" &&
      previous?.sample.status === "complete" &&
      stillActive.length === count &&
      stillActive.every((pid) => {
        const old = previous!.sample.processes.find((row) => row.pid === pid),
          now = sample.processes.find((row) => row.pid === pid);
        return old && now && now.cpuMs > old.cpuMs;
      })
    )
      options.onProductiveOverlap?.(stillActive);
    previous = resources.at(-1);
  }
  const sampler = (async () => {
    while (!stopped) {
      await sampleResources(true);
      // Measurement cadence only. Progress assertions use jobs/CPU and captured exit, never this delay.
      await NodeTimersPromises.setTimeout(resourceGapMs, undefined, {
        signal: samplingController.signal,
      }).catch(() => {});
      if (samplingController.signal.aborted) return;
    }
  })();
  let shutdownProved = false;
  const shutdown = async () => {
    if (shutdownProved) return;
    await supervisor.shutdown();
    shutdownProved = true;
    options.onShutdown?.();
  };
  const measure = async () => {
    // All 8N keys are synthetic and bounded. The first 4N stay resident together.
    for (let key = 0; key < 8 * count; key++) {
      const cwd = NodePath.join(directory, `workspace-${key}`);
      await NodeFSP.mkdir(cwd);
      await NodeFSP.writeFile(NodePath.join(cwd, ".gitignore"), "ignored/\n");
      const content = qualificationContent(key, files);
      if (Buffer.byteLength(content) * files > qualificationFixture.maxWorkspaceBytes)
        throw new Error("Qualification workspace exceeds fixed density bound");
      for (let file = 0; file < files; file++)
        await NodeFSP.writeFile(NodePath.join(cwd, `file-${file}.txt`), content);
      keys.push(supervisor.register({ cwd, variant: qualificationVariant(key) }));
    }
    // The baseline flushes its fixture at the same point, before any measured window.
    const fixtureSync = await syncFixture(directory);
    const qualifyGeneration = (handle: LogicalFinderHandle) =>
      generationEvidence.qualify(handle, phase, async () => {
        const result = await supervisor.run(
          handle,
          "searchContents",
          {
            query: "needle",
            limit: 32,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          },
          controller.signal,
        );
        if (result.matches.length === 0)
          throw new Error("Generation basis grep did no useful work");
        generationEvidence.confirmPositive(handle);
      });
    const request = async (handle: LogicalFinderHandle) => {
      if (controller.signal.aborted) throw new Error("Qualification deadline");
      if (handle.key.variant === "content") {
        const result = await supervisor.run(
          handle,
          "searchContents",
          { query: "needle", limit: 32, caseSensitive: true, wholeWord: false, useRegex: false },
          controller.signal,
        );
        if (result.matches.length === 0)
          throw new Error("Native content search did no useful work");
        generationEvidence.confirmPositive(handle);
        // Full absent-match traversal prevents a first-file hit from being the
        // only productive sample; this uses the existing native grep algorithm.
        const absent = await supervisor.run(
          handle,
          "searchContents",
          {
            query: qualificationFixture.zeroMatchQuery,
            limit: 32,
            caseSensitive: true,
            wholeWord: false,
            useRegex: qualificationFixture.zeroMatchUseRegex,
          },
          controller.signal,
        );
        if (
          absent.matches.length !== 0 ||
          absent.truncated ||
          absent.regexFallbackError !== undefined
        )
          throw new Error("Fixed native zero-match traversal failed or fell back");
      } else {
        const result = await supervisor.run(
          handle,
          "search",
          { query: "file", limit: 32 },
          controller.signal,
        );
        if (result.entries.length === 0) throw new Error("Native path search did no useful work");
      }
      await qualifyGeneration(handle);
    };
    setPhase("cold-all-resident");
    for (const key of qualificationResidentOrder(count))
      await supervisor.ensure(keys[key]!, controller.signal);
    const warmCounts = observations.filter((event) => "counts" in event).at(-1);
    if (!warmCounts || !("counts" in warmCounts) || warmCounts.counts.physicalEntries !== 4 * count)
      throw new Error("All-resident native cohort was not constructed");
    const cohorts = Array.from({ length: count }, (_, slot) =>
      keys
        .slice(0, 4 * count)
        .filter((handle) => keySlots.get(keyIdentity(handle.key.cwd, handle.key.variant)) === slot),
    );
    assertBalancedCohorts(cohorts);
    const cohortMapping = cohorts.map((cohort, slot) =>
      cohort.map((handle) => {
        const binding = keyBindings.get(keyIdentity(handle.key.cwd, handle.key.variant));
        if (!binding || binding.token.slotId !== slot || !captured.has(binding.pid))
          throw new Error("Captured native cohort binding unavailable");
        return { ...handle.key, ...binding };
      }),
    );
    // Include path-only initial cohorts before warm-idle without changing the workload keys.
    for (const cohort of cohorts) await qualifyGeneration(cohort[0]!);
    setPhase("warm-idle");
    await phaseCheckpoint();
    await NodeTimersPromises.setTimeout(3_000, undefined, { signal: controller.signal });
    const windowsResult = [];
    const steadyRotationStart = rotations;
    for (let window = 0; window < windows; window++) {
      setPhase(`steady-${window}`);
      const loop = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
      loop.enable();
      emit("loop-window-begin");
      const observationStart = observations.length;
      try {
        await phaseCheckpoint();
        const pacing = makeWriterPacing(count);
        const result = await combinedReaderWriterWindow(
          NodePath.join(directory, `combined-${window}.sqlite`),
          count,
          acquisitions,
          async () => {
            if (options.diagnostic)
              diagnosticSink({
                kind: "combined",
                event: "compute-begin",
                phase,
                atMs: performance.now(),
              });
            try {
              // Continuous useful work on every child; all resident keys participate.
              await Promise.all(
                Array.from({ length: count }, async (_, lane) => {
                  for (let round = 0; round < acquisitions; round++) {
                    await request(cohorts[lane]![round % 4]!);
                    pacing.advance();
                  }
                }),
              );
            } finally {
              if (options.diagnostic)
                diagnosticSink({
                  kind: "combined",
                  event: "compute-end",
                  phase,
                  atMs: performance.now(),
                });
            }
          },
          () => observations.slice(observationStart),
          options.diagnostic ? (event) => diagnosticSink({ ...event, phase }) : undefined,
          pacing,
        );
        await phaseCheckpoint();
        windowsResult.push({
          ...result,
          loop: { p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
        });
      } finally {
        emit(
          "loop-window-end",
          {},
          { loop: { p99Ms: loop.percentile(99) / 1e6, maxMs: loop.max / 1e6 } },
        );
        loop.disable();
      }
    }
    const steadyRotations = rotations - steadyRotationStart;
    setPhase("serialized-negative-control");
    await phaseCheckpoint();
    const serializedExecutionStart = executions.length;
    for (let round = 0; round < acquisitions; round++)
      for (const cohort of cohorts) await request(cohort[round % 4]!);
    const serializedExecutions = executions.slice(serializedExecutionStart);
    await phaseCheckpoint();
    const churnWindows = [];
    for (const workingSet of workload.churnSets) {
      setPhase(`churn-${workingSet}`);
      const started = performance.now(),
        beforeRotations = rotations,
        beforeReopens = coldReopens;
      await phaseCheckpoint();
      const latency: number[] = [],
        passDurationsMs: number[] = [],
        failures: Record<string, number> = {};
      for (let round = 0; round < 3; round++) {
        const passStarted = performance.now();
        for (const handle of keys.slice(0, workingSet)) {
          const begin = performance.now();
          try {
            await request(handle);
            // Native filesystem watcher churn and ignored-file changes; actual refresh follows.
            const changed = NodePath.join(handle.key.cwd, "churn.txt"),
              moved = NodePath.join(handle.key.cwd, "renamed.txt");
            await NodeFSP.writeFile(changed, "needle churn\n".repeat(128));
            await NodeFSP.rename(changed, moved);
            await NodeFSP.mkdir(NodePath.join(handle.key.cwd, "ignored"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(handle.key.cwd, "ignored", "hidden.txt"),
              "needle ignored",
            );
            await supervisor.run(handle, "refresh", undefined, controller.signal);
            await NodeFSP.rm(moved);
          } catch (cause) {
            const reason =
              typeof cause === "object" && cause !== null && "reason" in cause
                ? String(cause.reason)
                : "unknown";
            failures[reason] = (failures[reason] ?? 0) + 1;
          }
          latency.push(performance.now() - begin);
        }
        // Hot sibling traffic through surviving cached facades after rotation.
        for (const hot of keys.slice(0, count)) await request(hot);
        passDurationsMs.push(performance.now() - passStarted);
      }
      await phaseCheckpoint();
      churnWindows.push({
        workingSet,
        durationMs: performance.now() - started,
        latency: percentiles(latency),
        // Raw material for the report-only statistic forms (comparisonForms).
        latencySamplesMs: latency,
        passDurationsMs,
        failures,
        rotations: rotations - beforeRotations,
        demandReopens: coldReopens - beforeReopens,
      });
    }
    setPhase("churn-settling");
    await phaseCheckpoint();
    await NodeTimersPromises.setTimeout(3_000, undefined, { signal: controller.signal });
    await phaseCheckpoint();
    setPhase("shutdown");
    await phaseCheckpoint();
    await generationEvidence.stopAndDrain();
    await shutdown();
    await sampleResources();
    stopped = true;
    samplingController.abort();
    await sampler;
    await resourceTail;
    monitor.disable();
    const retention = {
      workload,
      elapsedMs: performance.now() - measurementStarted,
      observations: observationStream.report(),
      executions: executionStream.report(),
      resources: resourceStream.report(),
    };
    const retentionComplete = qualificationRetentionComplete(retention);
    const generationEvidenceComplete =
      generations.length >= count &&
      generations.every(
        (record) =>
          record.grep !== undefined &&
          !record.faulted &&
          record.poolReads.length > 0 &&
          record.poolReads.every((read) => read.observation.status === "complete"),
      );
    const resourceResult = resourcePredicates(
      resources.map((row) => row.sample),
      process.pid,
      count,
    );
    const { childRssWithinBudget } = resourceResult;
    // A whole OS sampling interval must be contained by a conservative worker
    // execution interval for every child. Clock uncertainty narrows, never widens, proof.
    for (let i = 1; i < resources.length; i++) {
      const before = resources[i - 1]!,
        now = resources[i]!;
      if (
        !now.phase.startsWith("steady-") ||
        before.phase !== now.phase ||
        before.sample.status !== "complete" ||
        now.sample.status !== "complete"
      )
        continue;
      const children = now.sample.processes.filter((row) => row.pid !== process.pid);
      if (
        children.length === count &&
        children.every((row) => {
          const old = before.sample.processes.find((item) => item.pid === row.pid);
          return (
            old &&
            row.cpuMs > old.cpuMs &&
            executions.some(
              (interval) =>
                interval.pid === row.pid &&
                interval.phase === now.phase &&
                interval.start <= before.at &&
                interval.end >= now.finishedAt,
            )
          );
        })
      )
        productiveOverlapSamples++;
    }
    const overlaps = (events: typeof executions) =>
      events.some((left) =>
        events.some(
          (right) =>
            right.pid !== left.pid &&
            Math.max(left.start, right.start) < Math.min(left.end, right.end),
        ),
      );
    const serializedNegativeControl =
      serializedExecutions.length >= count * acquisitions && !overlaps(serializedExecutions);
    const parentCpu = process.cpuUsage(parentCpuStart),
      mainThreadCpu = process.threadCpuUsage(mainThreadCpuStart);
    const queues = windowsResult.map((window) => window.readerQueue);
    const normalTargets =
      windowsResult.length >= 3 &&
      windowsResult.every(
        (window) =>
          window.readerQueue.count >= 500 &&
          (window.readerQueue.p95 ?? Infinity) <= 10 &&
          (window.readerQueue.p99 ?? Infinity) <= 50 &&
          window.loop.p99 <= 50 &&
          window.loop.max <= 100,
      );
    const comparisonBaseline = {
      writerP99Ms: options.baselineWriterP99Ms,
      writerP95Ms: options.baselineWriterP95Ms,
      loopP99Ms: options.baselineLoopP99Ms,
      churn: options.baselineChurn,
      writerSamplesMs: options.baselineWriterSamplesMs,
    };
    const comparison = splitComparativePredicates(
      comparativePredicates(windowsResult, churnWindows, comparisonBaseline),
    );
    const lifecycleSamples = observations.flatMap((event) =>
      "counts" in event ? [event.counts] : [],
    );
    const lifecycleBounds =
      lifecycleSamples.length === 0
        ? "unknown"
        : lifecycleSamples.every(
            (counts) =>
              counts.chargedAllocations <= 4 * count &&
              counts.physicalEntries <= 4 * count &&
              counts.retiringGenerations <= count,
          );
    const resourceCoverage = {
      samples: resources.length,
      missingPidSamples: resources.filter((row) => row.sample.missingPids.length > 0).length,
      threadCountsAvailable:
        resourceResult.resourcesComplete &&
        resources.some((row) => row.sample.processes.length > 1) &&
        resources.every((row) => row.sample.processes.every((item) => item.threads !== undefined)),
      watchCountsAvailable:
        resourceResult.resourcesComplete &&
        resources.some((row) => row.sample.processes.length > 1) &&
        resources.every((row) =>
          row.sample.processes.every((item) => item.inotifyWatches !== undefined),
        ),
      nativeTailInternalQueues: "unknown",
      childAvailableParallelism: generations.every((record) => record.runtimeMetadata !== undefined)
        ? "observed"
        : "unknown",
    };
    const macNativePoolComparison = macCensus?.comparison() ?? null;
    const threadBudget = evaluateNativeThreadBudget({
      configuredN: count,
      platform: HostProcess.Platform.defaultValue(),
      parentPid: process.pid,
      macPerformanceCores,
      macNativePoolCensusVerified: macNativePoolComparison?.verified === true,
      generations,
      samples: resources,
      lifecycleBounds,
      observationComplete: !samplerFailure && retentionComplete && generationEvidenceComplete,
    });
    return {
      ...(options.diagnostic
        ? {
            eligible: false as const,
            diagnostic: {
              eligible: false as const,
              mode: options.diagnostic.mode,
              cpuResources: cpuResourceStream.rows,
              cpuRetention: cpuResourceStream.report(),
              nominalSamplingGapMs: resourceGapMs,
              cpuMeaning:
                "Read/phase wall spans overlap work; process CPU includes reader/checkpoint threads. Thread CPU includes interleaved parent work, not observer-exclusive CPU.",
            },
          }
        : {}),
      schema: options.diagnostic
        ? "jones.server-parallelism.native-diagnostic/v1"
        : "jones.server-parallelism.native-qualification/v1",
      build: command.build,
      count,
      windows: windowsResult,
      churnWindows,
      queues,
      request: percentiles(requestMs),
      resources,
      retention,
      generationEvidence: generations.map((record) => ({
        pid: record.pid,
        bootstrap: record.bootstrap,
        grep: record.grep ?? null,
        retirementStartedAt: record.retirementStartedAt ?? null,
        basisGrepAttempted: record.basisGrepAttempted,
        basisGrepFailure: record.basisGrepFailure ?? null,
        poolReads: record.poolReads,
      })),
      fixture: {
        ...qualificationFixture,
        repetitions: files === 512 ? qualificationFixture.repetitions : 256,
        id: qualificationFixtureId,
        files,
        count,
      },
      cohortMapping,
      fixtureSync,
      observerDuty: observerDuty(resources),
      productiveOverlapSamples,
      executions,
      resourceCoverage,
      populationSampling,
      macNativePoolComparison,
      threadBudget,
      serializedNegativeControl,
      steadyRotations,
      rotations,
      shutdownProved,
      parentCpu,
      mainThreadCpu,
      resourceMeaning:
        "parentCpu includes reader/checkpoint threads; mainThreadCpu is the serving harness thread; child CPU/RSS are separate samples; native pool observations use bounded OS reads (macOS sample can transiently suspend threads)",
      childRssWithinBudget,
      predicates: {
        productiveOverlap: productiveOverlapSamples > 0,
        serializedNegativeControl,
        normalTargets,
        ...comparison.gating,
        shutdownProved,
        lifecycleBounds,
        guardianResourcesObserved: observations.some((event) => event.phase === "resources")
          ? true
          : "unknown",
        noSteadyChurn: steadyRotations === 0,
        churnFailuresAbsent:
          churnWindows.length === 2 &&
          churnWindows.every((window) => Object.keys(window.failures).length === 0),
        resourcesComplete: resourceResult.resourcesComplete && !samplerFailure && retentionComplete,
        observationComplete:
          retentionComplete &&
          generationEvidenceComplete &&
          windowsResult.every((window) => !window.observationLimitReached),
        // Resource ceilings need exact-host interpretation.
        generationEvidenceComplete,
        aggregateResourceBudget: threadBudget.predicate,
        childRssWithinBudget,
      },
      // Reported beside the gate; a failure here alone does not fail qualification.
      informationalPredicates: comparison.informational,
      // Report-only statistic forms beside the gating predicates (owner decisions D1/D3).
      comparisonForms: comparisonForms(windowsResult, churnWindows, comparisonBaseline),
      writerPooled: percentiles(windowsResult.flatMap((window) => window.writerSamplesMs)),
      observations,
      computePhases: summarizeComputeObservations(observations),
      guardianRss: observations.filter((event) => event.phase === "resources"),
      guardianRssAvailability: observations.some((event) => event.phase === "resources")
        ? "observed"
        : "unavailable",
      timingMeaning:
        "execute is child-local; reply is chunk preparation/delivery before terminal encoding; reply_delivery is an interval estimate including terminal encoding, with per-exchange clock uncertainty; null is unavailable",
      missingCapabilities: [
        "full native-tail phase/pending queues",
        ...(threadBudget.basis === "unknown"
          ? ["qualified per-generation native thread pool basis"]
          : []),
        ...(HostProcess.Platform.defaultValue() === "darwin"
          ? ["kernel watcher counts (OS-specific)"]
          : []),
      ],
    };
  };

  const [measurement] = await Promise.allSettled([measure()]);
  const failures = new Set<unknown>();
  if (measurement.status === "rejected") failures.add(measurement.reason);
  clearTimeout(deadline);
  controller.abort();
  options.signal?.removeEventListener("abort", abort);
  await finalizeNativeGenerationEvidence(generationEvidence, shutdown).catch((cause: unknown) => {
    failures.add(cause);
  });
  // Keep sampling throughout teardown. An uncertain retirement throws and
  // cannot produce a successful complete report.
  stopped = true;
  samplingController.abort();
  try {
    await sampler;
    await resourceTail;
    // Drain only reads already admitted by the full collector, after workload/retirement.
    if (options.diagnostic) await Promise.all(pendingDiagnosticReads);
  } catch (cause) {
    failures.add(cause);
  } finally {
    monitor.disable();
    finishPhase();
  }
  // Fixture removal is the invoking harness owner's duty after reading the report.
  // Uncertain retirement must preserve the journal and fixture for reconciliation.
  if (failures.size > 1)
    throw new AggregateError(failures, "Native qualification and teardown failed");
  if (measurement.status === "fulfilled" && failures.size === 0) return measurement.value;
  throw failures.values().next().value;
}
