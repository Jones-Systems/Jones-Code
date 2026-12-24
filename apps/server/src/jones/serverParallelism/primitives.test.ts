import { describe, expect, it } from "@effect/vitest";
import { diagnosticTrace, type DiagnosticEvent } from "./diagnosticObservation.ts";
import { observeRequestTiming, observeSafely, type ComputeObservation } from "./observations.ts";
import { resolveServerParallelismProfile } from "./config.ts";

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

  it("latches loss without replacing earlier retained identity or admitting later events", () => {
    const event: DiagnosticEvent = {
      kind: "qualification",
      event: "phase-begin",
      atMs: 0,
      phase: "steady-0",
    };
    const trace = diagnosticTrace(1);
    trace.append(event);
    trace.append({ ...event, atMs: 2 });
    trace.append({ ...event, atMs: 3 });
    expect(trace.rows).toEqual([event]);
    expect(trace.report()).toEqual({
      capacity: 1,
      attempted: 3,
      retained: 1,
      dropped: 2,
      overflow: true,
    });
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
