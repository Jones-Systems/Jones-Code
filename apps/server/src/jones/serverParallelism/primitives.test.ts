import { assert, describe, expect, it } from "@effect/vitest";
import { CapturedSampling, untilSamplingAbort } from "./capturedSampling.ts";
import { makeWriterPacing, writerCoverage } from "./writerPacing.ts";
import { observeRequestTiming, observeSafely, type ComputeObservation } from "./observations.ts";
import { observerDuty, startPeriodicObserver } from "./observerSymmetry.ts";
import { processResourceSample } from "./resourceSamples.ts";
import { resolveServerParallelismProfile } from "./config.ts";
import { summarizeComputeObservations } from "./combinedQualification.ts";

describe("server parallelism profiles", () => {
  it("defaults to two readers and compute workers without machine heuristics", () => {
    expect(resolveServerParallelismProfile(undefined)).toEqual({
      profile: "laptop",
      selectionSource: "default",
      readerCount: 2,
      computeWorkerCount: 2,
    });
  });

  it("requires an explicit VPS selection for three of each", () => {
    expect(resolveServerParallelismProfile("vps")).toEqual({
      profile: "vps",
      selectionSource: "environment",
      readerCount: 3,
      computeWorkerCount: 3,
    });
    expect(resolveServerParallelismProfile("laptop").selectionSource).toBe("environment");
    expect(Object.isFrozen(resolveServerParallelismProfile("vps"))).toBe(true);
  });

  it("rejects explicit empty, misspelled and numeric profiles", () => {
    for (const value of ["", " ", "VPS", "vps ", "server", "2", "3"]) {
      expect(() => resolveServerParallelismProfile(value)).toThrow(
        "JONES_SERVER_PARALLELISM_PROFILE must be laptop or vps.",
      );
    }
  });
});

describe("captured sampling", () => {
  it("closes only the captured generation and drains every prior read before retirement", async () => {
    const old = new CapturedSampling();
    const replacement = new CapturedSampling();
    const first = old.acquire()!;
    const second = old.acquire()!;
    let drained = false;
    const retirement = old.closeAndDrain().then(() => {
      drained = true;
    });
    expect(old.acquire()).toBeUndefined();
    const later = replacement.acquire();
    expect(later).toBeTypeOf("function");
    first();
    await Promise.resolve();
    expect(drained).toBe(false);
    first(); // Duplicate release cannot discharge the second admitted read.
    await Promise.resolve();
    expect(drained).toBe(false);
    second();
    await retirement;
    expect(drained).toBe(true);
    later!();
    await replacement.closeAndDrain();
  });

  it("abort remains failed and closed while late genuine reads drain without retrospective success", async () => {
    const capture = new CapturedSampling();
    const finish = capture.acquire()!;
    const controller = new AbortController();
    const drain = capture.closeAndDrain(controller.signal);
    controller.abort();
    await expect(drain).rejects.toThrow("Sampling drain aborted");
    expect(capture.acquire()).toBeUndefined();
    finish();
    await capture.closeAndDrain();
    await expect(drain).rejects.toThrow("Sampling drain aborted");
  });

  it("preserves an external failed read instead of interpreting disappearance as exit", async () => {
    const external = Promise.withResolvers<void>();
    const observed = untilSamplingAbort(external.promise);
    external.reject(new Error("captured PID disappeared"));
    await expect(observed).rejects.toThrow("captured PID disappeared");
  });
});

describe("writer pacing", () => {
  const settled = async (pending: Promise<void>) => {
    let done = false;
    void pending.then(() => {
      done = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    return done;
  };

  it("admits transaction i only after i compute requests per lane", async () => {
    const pacing = makeWriterPacing(3);
    assert.isTrue(await settled(pacing.until(0)));
    const second = pacing.until(2);
    for (let request = 0; request < 5; request++) pacing.advance();
    assert.isFalse(await settled(second));
    pacing.advance();
    assert.isTrue(await settled(second));
    assert.equal(pacing.progress(), 6);
  });

  it("releases every waiter when compute settles early, including after failure", async () => {
    const pacing = makeWriterPacing(2);
    const late = [pacing.until(400), pacing.until(499)];
    pacing.advance();
    assert.isFalse(await settled(late[0]!));
    pacing.finish();
    assert.isTrue(await settled(late[0]!));
    assert.isTrue(await settled(late[1]!));
    assert.isTrue(await settled(pacing.until(10_000)));
  });

  it("rejects a lane count that cannot pace", () => {
    assert.throws(() => makeWriterPacing(0));
    assert.throws(() => makeWriterPacing(1.5));
  });

  it("reports writer coverage of the compute span and keeps absence explicit", () => {
    assert.deepEqual(writerCoverage({ start: 10, end: 110 }, { start: 12, end: 102 }), {
      computeMs: 100,
      writerSpanMs: 90,
      coverage: 0.9,
    });
    assert.isNull(writerCoverage(undefined, { start: 0, end: 1 }));
    assert.isNull(writerCoverage({ start: 5, end: 5 }, { start: 5, end: 5 })?.coverage);
  });
});

describe("observer symmetry", () => {
  it("summarizes sampler duty per steady phase only", () => {
    assert.deepEqual(
      observerDuty([
        { at: 0, finishedAt: 5, phase: "fixture" },
        { at: 10, finishedAt: 14, phase: "steady-0" },
        { at: 20, finishedAt: 26, phase: "steady-0" },
        { at: 30, finishedAt: 30, phase: "steady-1" },
      ]),
      [
        { phase: "steady-0", samples: 2, busyMs: 10, spanMs: 16, duty: 10 / 16 },
        { phase: "steady-1", samples: 1, busyMs: 0, spanMs: 0, duty: null },
      ],
    );
  });

  it("records each sample with its phase and stops without waiting out the gap", async () => {
    let clock = 0;
    let stop: (() => Promise<unknown>) | undefined;
    const stopped = Promise.withResolvers<unknown>();
    const observer = startPeriodicObserver({
      gapMs: 60_000,
      pids: [process.pid],
      phase: () => "steady-0",
      now: () => (clock += 2),
      sample: async (pids) => {
        // Stop from inside the first sample: the pending gap must not hold the loop open.
        queueMicrotask(() => void stop!().then(stopped.resolve));
        return processResourceSample(pids, [], ["synthetic"]);
      },
    });
    stop = observer.stop;
    const summary = await stopped.promise;
    assert.deepEqual(summary, {
      gapMs: 60_000,
      readsPerSample: 1,
      samples: 1,
      incomplete: 1,
      duty: [{ phase: "steady-0", samples: 1, busyMs: 2, spanMs: 2, duty: 1 }],
    });
  });

  it("repeats the read per tick to match the candidate's per-tick process count", async () => {
    let reads = 0;
    let stop: (() => Promise<unknown>) | undefined;
    const stopped = Promise.withResolvers<unknown>();
    const observer = startPeriodicObserver({
      gapMs: 60_000,
      pids: [process.pid],
      reads: 3,
      phase: () => "steady-0",
      sample: async (pids) => {
        if (++reads === 3) queueMicrotask(() => void stop!().then(stopped.resolve));
        // Only the middle read is incomplete; the tick keeps that status.
        return { ...processResourceSample(pids, []), status: reads === 2 ? "partial" : "complete" };
      },
    });
    stop = observer.stop;
    const summary = (await stopped.promise) as { samples: number; readsPerSample: number };
    assert.equal(reads, 3);
    assert.equal(summary.samples, 1);
    assert.equal(summary.readsPerSample, 3);
    assert.equal(observer.rows[0]!.status, "partial");
  });
});

describe("observation sinks", () => {
  it("keeps resource lifecycle callbacks running when an observation sink fails", () => {
    const delivered: number[] = [];
    const observe = observeSafely<number>((event) => {
      delivered.push(event);
      throw new Error("telemetry unavailable");
    });
    expect(() => {
      observe(1);
      observe(2);
    }).not.toThrow();
    expect(delivered).toEqual([1, 2]);
    expect(() => observeSafely(undefined)(1)).not.toThrow();
  });

  it("reports absent optional telemetry as unavailable and never inserts zero samples", () => {
    const events: ComputeObservation[] = [];
    const base = {
      slotId: 1,
      generation: 2,
      queueDepth: 0,
      operation: "refresh" as const,
      outcome: "failed" as const,
    };
    observeRequestTiming((event) => {
      events.push(event);
      throw new Error("sink");
    }, base);
    expect(events.map((event) => ("durationMs" in event ? event.durationMs : undefined))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(events.map((event) => event.phase)).toEqual([
      "execute",
      "reply",
      "reply_delivery",
      "parent_continuation",
    ]);
    const summary = summarizeComputeObservations(events);
    expect(summary.execute).toMatchObject({
      count: 0,
      unavailable: 1,
      max: null,
      availability: "unavailable",
    });
  });

  it("distinguishes successful execution from cancelled reply delivery and retains interval uncertainty", () => {
    const events: ComputeObservation[] = [];
    observeRequestTiming(
      (event) => events.push(event),
      { slotId: 0, generation: 9, queueDepth: 2, operation: "search", outcome: "cancelled" },
      {
        worker: {
          parentSentMs: 1,
          receivedMs: 10_000,
          executionStartedMs: 10_002,
          executionCompletedMs: 10_012,
          executionOutcome: "ok",
          replyStartedMs: 10_015,
          handoffMs: 10_030,
        },
        delivery: {
          lowerMs: 0,
          upperMs: 8,
          durationMs: 4,
          uncertaintyMs: 4,
          offsetLowerMs: -10_000,
          offsetUpperMs: -9992,
        },
        parentContinuationMs: 3,
      },
    );
    expect(events).toMatchObject([
      {
        phase: "execute",
        durationMs: 10,
        outcome: "ok",
        workerStartedMs: 10_002,
        workerCompletedMs: 10_012,
      },
      { phase: "reply", durationMs: 15, outcome: "cancelled" },
      {
        phase: "reply_delivery",
        durationMs: 4,
        estimated: true,
        lowerMs: 0,
        upperMs: 8,
        uncertaintyMs: 4,
      },
      { phase: "parent_continuation", durationMs: 3 },
    ]);
  });
});
