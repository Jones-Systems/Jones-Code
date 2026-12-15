import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProgressTripwire,
  TripwireScopeKey,
  type EvaluateTripwiresInput,
  type TripwireThreadObservations,
} from "@t3tools/contracts/jones/progressTripwire";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  ACTIVE_CLOCK_SUBJECT_KEY,
  DEFAULT_TRIPWIRE_CONFIG,
  evaluateTripwires,
  peerSubjectKey,
  pullRequestSubjectKey,
  scopeSubjectKey,
} from "./evaluateTripwires.ts";
import {
  PULL_REQUEST,
  THREAD_A,
  THREAD_B,
  at,
  checkRun,
  checkpoint,
  findTripwire,
  observed,
} from "./progressTripwire.testkit.ts";

const decodeTripwire = Schema.decodeUnknownSync(ProgressTripwire);

const evaluate = (now: number, ...threads: ReadonlyArray<TripwireThreadObservations>) =>
  evaluateTripwires({ now: at(now), threads });

const only = (tripwires: ReadonlyArray<ProgressTripwire>) => {
  expect(tripwires).toHaveLength(1);
  return tripwires[0]!;
};

describe("evaluateTripwires TW-1 ci_review_streak", () => {
  const withRuns = (
    runs: Parameters<typeof checkRun>[],
    basis: "observed" | "unknown" = "observed",
  ): TripwireThreadObservations => ({
    threadId: THREAD_A,
    pullRequests: [
      { pullRequestId: PULL_REQUEST, basis, runs: runs.map((run) => checkRun(...run)) },
    ],
  });

  it("counts distinct red heads since the last green", () => {
    const tripwire = only(
      evaluate(
        60,
        withRuns([
          ["head-1", 1, "failure", 10],
          ["head-2", 1, "success", 20],
          ["head-3", 1, "failure", 30],
          ["head-4", 1, "failure", 40],
          ["head-4", 1, "failure", 45],
        ]),
      ),
    );
    expect(tripwire).toEqual({
      kind: "ci_review_streak",
      level: "advised",
      threadId: THREAD_A,
      subjectKey: pullRequestSubjectKey(PULL_REQUEST),
      count: 2,
      threshold: 3,
      since: at(30),
      lastAdvanceAt: at(20),
      basis: "observed",
    });
    expect(decodeTripwire(tripwire)).toEqual(tripwire);
  });

  it("counts reruns of one head, and pending or missing gates neither count nor clear", () => {
    const tripwire = only(
      evaluate(
        60,
        withRuns([
          ["head-1", 1, "failure", 10],
          ["head-1", 2, "pending", 20],
          ["head-1", 2, "failure", 25],
          ["head-1", 3, "missing", 30],
          ["head-1", 4, "pending", 40],
        ]),
      ),
    );
    expect(tripwire).toMatchObject({ level: "open", count: 3, since: at(10) });
  });

  it("clears on a green required gate within one evaluation, even at the same instant", () => {
    const tripwire = only(
      evaluate(
        60,
        withRuns([
          ["head-1", 1, "failure", 10],
          ["head-2", 1, "failure", 20],
          ["head-3", 1, "failure", 30],
          ["head-3", 2, "success", 30],
        ]),
      ),
    );
    expect(tripwire).toMatchObject({
      level: "clear",
      count: 0,
      lastAdvanceAt: at(30),
      since: at(30),
    });
  });

  it("does not trip when the current gate or the source is unknown", () => {
    const failures: Parameters<typeof checkRun>[] = [
      ["head-1", 1, "failure", 10],
      ["head-2", 1, "failure", 20],
      ["head-3", 1, "failure", 30],
    ];
    expect(only(evaluate(60, withRuns([...failures, ["head-4", 1, "unknown", 40]])))).toMatchObject(
      {
        level: "clear",
        count: 3,
        basis: "unknown",
      },
    );
    expect(only(evaluate(60, withRuns(failures, "unknown")))).toMatchObject({
      level: "clear",
      basis: "unknown",
    });
    const unreadable = withRuns(failures);
    const pullRequest = unreadable.pullRequests![0]!;
    expect(
      only(
        evaluateTripwires({
          now: at(60),
          threads: [
            {
              ...unreadable,
              pullRequests: [
                {
                  ...pullRequest,
                  runs: [...pullRequest.runs, { ...pullRequest.runs[0]!, observedAt: "yesterday" }],
                },
              ],
            },
          ],
        }),
      ),
    ).toMatchObject({ level: "clear", basis: "unknown" });
  });

  it("keeps the latest report of each run", () => {
    expect(
      only(
        evaluate(
          60,
          withRuns([
            ["head-1", 1, "failure", 10],
            ["head-1", 1, "pending", 5],
            ["head-2", 1, "pending", 15],
            ["head-2", 1, "failure", 20],
            ["head-3", 1, "failure", 30],
          ]),
        ),
      ),
    ).toMatchObject({ level: "open", count: 3 });
  });
});

describe("evaluateTripwires TW-2 redelegation", () => {
  const scopeA = "a".repeat(64);
  const scopeB = "b".repeat(64);
  const delegating = (
    admissions: ReadonlyArray<readonly [taskId: string, scopeKey: string, minutes: number]>,
  ): TripwireThreadObservations => ({
    threadId: THREAD_A,
    delegations: {
      basis: "observed",
      admissions: admissions.map(([taskId, scopeKey, minutes]) => ({
        taskId,
        scopeKey: TripwireScopeKey.make(scopeKey),
        admittedAt: at(minutes),
      })),
    },
  });

  it("is advised at the second admission of a scope and open at the third", () => {
    const tripwires = evaluate(
      24 * 60 + 30,
      delegating([
        ["task-1", scopeA, 10],
        ["task-2", scopeA, 50],
        ["task-3", scopeA, 70],
        ["task-3", scopeA, 80],
        ["task-4", scopeB, 70],
        ["task-5", scopeB, 75],
      ]),
    );
    // task-1 left the 24-hour window; task-3 counts once.
    expect(
      findTripwire(tripwires, THREAD_A, "redelegation", scopeSubjectKey(scopeA)),
    ).toMatchObject({
      level: "advised",
      count: 2,
      since: at(50),
    });
    expect(
      findTripwire(tripwires, THREAD_A, "redelegation", scopeSubjectKey(scopeB)),
    ).toMatchObject({
      level: "advised",
      count: 2,
    });
    expect(
      findTripwire(
        evaluate(
          90,
          delegating([
            ["task-1", scopeA, 10],
            ["task-2", scopeA, 50],
            ["task-3", scopeA, 70],
          ]),
        ),
        THREAD_A,
        "redelegation",
        scopeSubjectKey(scopeA),
      ),
    ).toMatchObject({ level: "open", count: 3, since: at(10) });
  });

  it("is not reset by an advance, only by the window", () => {
    const tripwire = only(
      evaluate(90, {
        ...delegating([
          ["task-1", scopeA, 10],
          ["task-2", scopeA, 50],
          ["task-3", scopeA, 70],
        ]),
        advances: observed([checkpoint("work", 80)]),
      }),
    );
    expect(tripwire).toMatchObject({ level: "open", lastAdvanceAt: at(80) });
  });
});

describe("evaluateTripwires TW-3 stalled_advance", () => {
  const running = (
    runtime: Partial<NonNullable<TripwireThreadObservations["runtime"]>>,
    // Null leaves advances unobserved.
    advances: TripwireThreadObservations["advances"] | null = observed([checkpoint("start", 0)]),
  ): TripwireThreadObservations => ({
    threadId: THREAD_A,
    ...(advances === null ? {} : { advances }),
    runtime: {
      basis: "observed",
      runs: [{ runId: "run-1", startedAt: at(0), endedAt: null }],
      waits: [],
      pauses: [],
      ...runtime,
    },
  });

  it("counts whole active intervals since the last advance", () => {
    expect(only(evaluate(39, running({})))).toMatchObject({ level: "clear", count: 1 });
    expect(only(evaluate(45, running({})))).toMatchObject({
      level: "advised",
      count: 2,
      subjectKey: ACTIVE_CLOCK_SUBJECT_KEY,
      since: at(0),
      lastAdvanceAt: at(0),
    });
    expect(only(evaluate(60, running({})))).toMatchObject({ level: "open", count: 3 });
    // A checkpoint that changed nothing is not an advance.
    expect(
      only(
        evaluate(60, running({}, observed([checkpoint("start", 0), checkpoint("empty", 50, 0)]))),
      ),
    ).toMatchObject({ level: "open" });
  });

  it("restarts at an advance and stops between runs", () => {
    expect(
      only(evaluate(90, running({}, observed([checkpoint("start", 0), checkpoint("more", 50)])))),
    ).toMatchObject({ level: "advised", count: 2, since: at(50), lastAdvanceAt: at(50) });
    expect(
      only(
        evaluate(
          240,
          running({
            runs: [
              { runId: "run-1", startedAt: at(0), endedAt: at(30) },
              { runId: "run-2", startedAt: at(200), endedAt: null },
              { runId: "run-2", startedAt: at(200), endedAt: at(210) },
            ],
          }),
        ),
      ),
    ).toMatchObject({ level: "open", count: 3 });
  });

  it("excludes calm waits and rate-limit pauses, but not owner input", () => {
    const waiting = (primary: "waiting_on_ci" | "needs_owner_input") =>
      running({ waits: [{ primary, since: at(5), until: null }] });
    expect(only(evaluate(180, waiting("waiting_on_ci")))).toMatchObject({
      level: "clear",
      count: 0,
    });
    expect(only(evaluate(180, waiting("needs_owner_input")))).toMatchObject({ level: "open" });
    expect(
      only(
        evaluate(
          180,
          running({
            waits: [{ primary: "waiting_on_children", since: at(10), until: at(100) }],
            pauses: [{ reason: "rate_limit", since: at(90), until: at(170) }],
          }),
        ),
      ),
    ).toMatchObject({ level: "clear", count: 1 });
  });

  it("does not trip without a complete view of advances or readable spans", () => {
    expect(only(evaluate(180, running({}, null)))).toMatchObject({
      level: "clear",
      count: 9,
      basis: "unknown",
    });
    expect(
      only(evaluate(180, running({}, { basis: "unknown", items: [checkpoint("start", 0)] }))),
    ).toMatchObject({ level: "clear", basis: "unknown" });
    expect(
      only(
        evaluate(
          180,
          running({ pauses: [{ reason: "rate_limit", since: at(50), until: at(40) }] }),
        ),
      ),
    ).toMatchObject({ level: "clear", basis: "unknown" });
    expect(only(evaluateTripwires({ now: "later", threads: [running({})] }))).toMatchObject({
      level: "clear",
      count: 0,
      since: at(0),
      basis: "unknown",
    });
  });
});

describe("evaluateTripwires TW-4 message_cycle", () => {
  const talking = (
    threadId: ThreadId,
    sent: ReadonlyArray<readonly [to: ThreadId, minutes: number, awaited?: boolean]>,
    // Null leaves advances unobserved.
    advances: TripwireThreadObservations["advances"] | null = observed([]),
  ): TripwireThreadObservations => ({
    threadId,
    ...(advances === null ? {} : { advances }),
    agentMessages: {
      basis: "observed",
      sent: sent.map(([toThreadId, minutes, awaited], index) => ({
        messageId: `${threadId}-${index}`,
        toThreadId,
        sentAt: at(minutes),
        awaited: awaited ?? false,
      })),
    },
  });

  it("counts round trips once per pair, on the lower thread", () => {
    const tripwire = only(
      evaluate(
        30,
        talking(THREAD_B, [
          [THREAD_A, 2],
          [THREAD_A, 6],
          [THREAD_A, 10],
          [THREAD_B, 11],
        ]),
        talking(THREAD_A, [
          [THREAD_B, 1],
          [THREAD_B, 4],
          [THREAD_B, 5],
          [THREAD_B, 8],
        ]),
      ),
    );
    expect(tripwire).toEqual({
      kind: "message_cycle",
      level: "open",
      threadId: THREAD_A,
      subjectKey: peerSubjectKey(THREAD_B),
      count: 3,
      threshold: 3,
      since: at(1),
      lastAdvanceAt: null,
      basis: "observed",
    });
  });

  it("ignores awaited sends and restarts at either thread's advance", () => {
    const exchange = [
      talking(THREAD_A, [
        [THREAD_B, 1],
        [THREAD_B, 5],
        [THREAD_B, 6, true],
        [THREAD_B, 9],
      ]),
      talking(THREAD_B, [
        [THREAD_A, 3],
        [THREAD_A, 7],
        [THREAD_A, 11],
      ]),
    ];
    expect(only(evaluate(30, ...exchange))).toMatchObject({ level: "open", count: 3 });
    expect(
      only(
        evaluate(30, exchange[0]!, { ...exchange[1]!, advances: observed([checkpoint("b", 8)]) }),
      ),
    ).toMatchObject({ level: "clear", count: 1, since: at(9), lastAdvanceAt: at(8) });
  });

  it("does not trip when the peer or an advance history is not observed", () => {
    const sent = [
      [THREAD_B, 1],
      [THREAD_B, 5],
      [THREAD_B, 9],
    ] as const;
    const replies = [
      [THREAD_A, 3],
      [THREAD_A, 7],
      [THREAD_A, 11],
    ] as const;
    expect(only(evaluate(30, talking(THREAD_A, sent)))).toMatchObject({
      basis: "unknown",
      level: "clear",
    });
    expect(
      only(evaluate(30, talking(THREAD_A, sent), talking(THREAD_B, replies, null))),
    ).toMatchObject({ basis: "unknown", level: "clear", count: 3 });
  });
});

describe("evaluateTripwires", () => {
  it("merges repeated reports of a thread and orders by thread, kind and subject", () => {
    const input: EvaluateTripwiresInput = {
      now: at(120),
      threads: [
        {
          threadId: THREAD_B,
          runtime: {
            basis: "observed",
            runs: [{ runId: "run", startedAt: at(0), endedAt: null }],
            waits: [],
            pauses: [],
          },
        },
        { threadId: THREAD_B, advances: observed([checkpoint("start", 0)]) },
        {
          threadId: THREAD_A,
          pullRequests: [{ pullRequestId: "pr-2", basis: "observed", runs: [] }],
        },
        {
          threadId: THREAD_A,
          pullRequests: [{ pullRequestId: "pr-1", basis: "observed", runs: [] }],
          delegations: { basis: "unknown", admissions: [] },
        },
      ],
    };
    expect(
      evaluateTripwires(input).map(({ threadId, kind, subjectKey, level }) => [
        threadId,
        kind,
        subjectKey,
        level,
      ]),
    ).toEqual([
      [THREAD_A, "ci_review_streak", "pr:pr-1", "clear"],
      [THREAD_A, "ci_review_streak", "pr:pr-2", "clear"],
      [THREAD_B, "stalled_advance", ACTIVE_CLOCK_SUBJECT_KEY, "open"],
    ]);
  });

  it("applies configured thresholds and falls back on unusable ones", () => {
    const thread: TripwireThreadObservations = {
      threadId: THREAD_A,
      advances: observed([checkpoint("start", 0)]),
      runtime: {
        basis: "observed",
        runs: [{ runId: "run", startedAt: at(0), endedAt: null }],
        waits: [],
        pauses: [],
      },
    };
    const input = { now: at(50), threads: [thread] };
    expect(
      only(
        evaluateTripwires(input, {
          ...DEFAULT_TRIPWIRE_CONFIG,
          stalledAdvance: { threshold: 5, intervalMinutes: 10 },
        }),
      ),
    ).toMatchObject({ level: "open", count: 5, threshold: 5 });
    expect(
      only(
        evaluateTripwires(input, {
          ...DEFAULT_TRIPWIRE_CONFIG,
          stalledAdvance: { threshold: Number.NaN, intervalMinutes: 0 },
        }),
      ),
    ).toMatchObject({ level: "advised", count: 2, threshold: 3 });
  });
});
