import {
  TripwireEffectDecision,
  deriveScopeKey,
  type EvaluateTripwiresInput,
  type TripwireRepeatedEffect,
} from "@t3tools/contracts/jones/progressTripwire";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { scopeSubjectKey } from "./evaluateTripwires.ts";
import {
  PROJECT,
  THREAD_A,
  THREAD_B,
  at,
  checkpoint,
  observed,
} from "./progressTripwire.testkit.ts";
import { decideRepeatedEffect, type RepeatedEffectRequest } from "./repeatedEffectGate.ts";

const decodeDecision = Schema.decodeUnknownSync(TripwireEffectDecision);
const lane = deriveScopeKey(PROJECT, "main", "builder", { explicitScopeKey: "lane-1" });
const otherLane = deriveScopeKey(PROJECT, "main", "builder", { explicitScopeKey: "lane-2" });

const delegated = (
  launches: number,
  basis: "observed" | "unknown" = "observed",
): EvaluateTripwiresInput => ({
  now: at(60),
  threads: [
    {
      threadId: THREAD_A,
      delegations: {
        basis,
        admissions: Array.from({ length: launches }, (_, index) => ({
          taskId: `task-${index + 1}`,
          scopeKey: lane,
          admittedAt: at(10 + index * 10),
        })),
      },
    },
  ],
});

const relaunch: TripwireRepeatedEffect = {
  kind: "delegate_task",
  threadId: THREAD_A,
  scopeKey: lane,
};

const decide = (input: EvaluateTripwiresInput, overrides: Partial<RepeatedEffectRequest> = {}) =>
  decodeDecision(
    decideRepeatedEffect({
      input,
      effect: relaunch,
      refusal: "refuse_repeat",
      override: false,
      ...overrides,
    }),
  );

describe("decideRepeatedEffect for delegate_task", () => {
  it("admits the second launch as advised and refuses the third with an override path", () => {
    expect(decide(delegated(1))).toMatchObject({
      outcome: "admitted",
      tripwire: { kind: "redelegation", level: "advised", count: 2 },
    });
    expect(decide(delegated(2))).toEqual({
      outcome: "refused",
      tripwire: {
        kind: "redelegation",
        level: "open",
        threadId: THREAD_A,
        subjectKey: scopeSubjectKey(lane),
        count: 3,
        threshold: 3,
        since: at(10),
        lastAdvanceAt: null,
        basis: "observed",
      },
      overridePath: "explicit_override",
    });
    expect(decide(delegated(2), { override: true })).toMatchObject({
      outcome: "admitted_by_override",
      tripwire: { level: "open", count: 3 },
    });
    expect(decide(delegated(2), { refusal: "off" })).toMatchObject({
      outcome: "admitted",
      tripwire: { level: "open" },
    });
  });

  it("never refuses a first launch, another scope or another thread", () => {
    expect(decide(delegated(5), { effect: { ...relaunch, scopeKey: otherLane } })).toEqual({
      outcome: "admitted",
      tripwire: null,
    });
    expect(decide(delegated(5), { effect: { ...relaunch, threadId: THREAD_B } })).toEqual({
      outcome: "admitted",
      tripwire: null,
    });
    expect(
      decide(delegated(0), {
        config: {
          ciReviewStreak: { threshold: 3 },
          redelegation: { threshold: 1, windowMinutes: 60 },
          stalledAdvance: { threshold: 3, intervalMinutes: 20 },
          messageCycle: { threshold: 3 },
        },
      }),
    ).toEqual({ outcome: "admitted", tripwire: null });
  });

  it("admits when the delegations are unknown or were not observed", () => {
    expect(decide(delegated(4, "unknown"))).toMatchObject({
      outcome: "admitted",
      tripwire: { level: "clear", basis: "unknown" },
    });
    expect(decide({ now: at(60), threads: [{ threadId: THREAD_A }] })).toEqual({
      outcome: "admitted",
      tripwire: null,
    });
  });

  it("refuses nothing because of an open stall or message cycle", () => {
    const input: EvaluateTripwiresInput = {
      now: at(300),
      threads: [
        {
          threadId: THREAD_A,
          advances: observed([checkpoint("start", 0)]),
          runtime: {
            basis: "observed",
            runs: [{ runId: "run", startedAt: at(0), endedAt: null }],
            waits: [],
            pauses: [],
          },
          delegations: {
            basis: "observed",
            admissions: [{ taskId: "task-1", scopeKey: lane, admittedAt: at(10) }],
          },
        },
      ],
    };
    expect(decide(input)).toMatchObject({ outcome: "admitted", tripwire: { level: "advised" } });
  });

  it("leaves its input unchanged", () => {
    const input = delegated(2);
    const before = structuredClone(input);
    decide(input);
    expect(input).toEqual(before);
  });
});
