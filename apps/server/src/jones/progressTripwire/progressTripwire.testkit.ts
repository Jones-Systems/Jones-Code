import { ProjectId, ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  TripwireEffectDecision,
  deriveScopeKey,
  tripwireLevelFor,
  type EvaluateTripwiresInput,
  type ProgressTripwire,
  type TripwireAdvance,
  type TripwireCheckRun,
  type TripwireEpisode,
  type TripwireKind,
  type TripwireThreadObservations,
} from "@t3tools/contracts/jones/progressTripwire";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  ACTIVE_CLOCK_SUBJECT_KEY,
  evaluateTripwires,
  peerSubjectKey,
  pullRequestSubjectKey,
  type TripwireConfig,
} from "./evaluateTripwires.ts";
import { decideRepeatedEffect, type RepeatedEffectRequest } from "./repeatedEffectGate.ts";
import { stepTripwireEpisodes, type TripwireEpisodeStep } from "./tripwireEpisodes.ts";

/** The three pure entry points, so simulations and invariants can run against planted faults. */
export interface TripwireSystem {
  readonly evaluate: (
    input: EvaluateTripwiresInput,
    config?: TripwireConfig,
  ) => ReadonlyArray<ProgressTripwire>;
  readonly decide: (request: RepeatedEffectRequest) => TripwireEffectDecision;
  readonly step: (
    episodes: ReadonlyArray<TripwireEpisode>,
    tripwires: ReadonlyArray<ProgressTripwire>,
    at: IsoDateTime,
  ) => TripwireEpisodeStep;
}

export const realSystem: TripwireSystem = {
  evaluate: evaluateTripwires,
  decide: decideRepeatedEffect,
  step: stepTripwireEpisodes,
};

const T0 = Date.parse("2026-12-11T08:00:00.000Z");
/** The instant `minutes` after 08:00 UTC on 11 December 2026. */
export const at = (minutes: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(T0 + minutes * 60_000));

export const THREAD_A = ThreadId.make("thread-a");
export const THREAD_B = ThreadId.make("thread-b");
const COORDINATOR = ThreadId.make("thread-coordinator");
export const PROJECT = ProjectId.make("project-jones-code");
export const PULL_REQUEST = "Jones-Systems/Jones-Code#2501";

export const checkpoint = (id: string, minutes: number, filesChanged = 1): TripwireAdvance => ({
  kind: "checkpoint_diff",
  checkpointId: id,
  at: at(minutes),
  filesChanged,
  linesAdded: filesChanged * 3,
  linesRemoved: 0,
});

export const checkRun = (
  headSha: string,
  attempt: number,
  requiredState: TripwireCheckRun["requiredState"],
  minutes: number,
): TripwireCheckRun => ({ headSha, attempt, requiredState, observedAt: at(minutes) });

export const observed = <A>(items: ReadonlyArray<A>) => ({ basis: "observed" as const, items });

export const findTripwire = (
  tripwires: ReadonlyArray<ProgressTripwire>,
  threadId: ThreadId,
  kind: TripwireKind,
  subjectKey: string,
): ProgressTripwire | undefined =>
  tripwires.find(
    (tripwire) =>
      tripwire.threadId === threadId &&
      tripwire.kind === kind &&
      tripwire.subjectKey === subjectKey,
  );

interface Tick {
  readonly tripwires: ReadonlyArray<ProgressTripwire>;
  readonly frames: TripwireEpisodeStep["frames"];
  readonly episodes: ReadonlyArray<TripwireEpisode>;
}

/** Evaluates each input in turn, carrying the episode ledger from one evaluation to the next. */
const runTicks = (
  system: TripwireSystem,
  inputs: ReadonlyArray<EvaluateTripwiresInput>,
): ReadonlyArray<Tick> => {
  let episodes: ReadonlyArray<TripwireEpisode> = [];
  return inputs.map((input) => {
    const tripwires = system.evaluate(input);
    const step = system.step(episodes, tripwires, input.now);
    episodes = step.episodes;
    return { tripwires, frames: step.frames, episodes };
  });
};

const decodeDecision = Schema.decodeUnknownSync(TripwireEffectDecision);

const expectSame = (failures: Array<string>, label: string, actual: unknown, expected: unknown) => {
  const shown = JSON.stringify(actual);
  const wanted = JSON.stringify(expected);
  if (shown !== wanted) failures.push(`${label}: expected ${wanted}, got ${shown}`);
};

const levelsOf = (
  ticks: ReadonlyArray<Tick>,
  threadId: ThreadId,
  kind: TripwireKind,
  subjectKey: string,
) => ticks.map(({ tripwires }) => findTripwire(tripwires, threadId, kind, subjectKey)?.level);

const nothingTrips = (failures: Array<string>, label: string, ticks: ReadonlyArray<Tick>) => {
  const tripped = ticks.flatMap(({ tripwires }) =>
    tripwires
      .filter(({ level }) => level !== "clear")
      .map(({ threadId, kind, subjectKey, level }) => `${threadId}/${kind}/${subjectKey}=${level}`),
  );
  expectSame(failures, `${label}: tripped`, tripped, []);
  expectSame(failures, `${label}: frames`, ticks.flatMap(({ frames }) => frames).length, 0);
};

/** SIM-14: three red heads then green open at the third, clear at green, one Impact Frame. */
const sim14ThreeRedHeadsThenGreen = (system: TripwireSystem): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const runs = [
    checkRun("head-1", 1, "failure", 10),
    checkRun("head-2", 1, "failure", 20),
    checkRun("head-3", 1, "failure", 30),
    checkRun("head-4", 1, "success", 40),
  ];
  const tick = (observedRuns: number, minutes: number): EvaluateTripwiresInput => ({
    now: at(minutes),
    threads: [
      {
        threadId: THREAD_A,
        pullRequests: [
          { pullRequestId: PULL_REQUEST, basis: "observed", runs: runs.slice(0, observedRuns) },
        ],
      },
    ],
  });
  // The third head is evaluated twice: a repeated open tick raises nothing.
  const ticks = runTicks(system, [tick(1, 11), tick(2, 21), tick(3, 31), tick(3, 35), tick(4, 41)]);
  const subject = pullRequestSubjectKey(PULL_REQUEST);
  expectSame(failures, "SIM-14 levels", levelsOf(ticks, THREAD_A, "ci_review_streak", subject), [
    "clear",
    "advised",
    "open",
    "open",
    "clear",
  ]);
  expectSame(
    failures,
    "SIM-14 frames per tick",
    ticks.map(({ frames }) => frames.length),
    [0, 0, 1, 0, 0],
  );
  const frame = ticks[2]?.frames[0];
  expectSame(
    failures,
    "SIM-14 frame",
    frame && {
      kind: frame.tripwire.kind,
      count: frame.tripwire.count,
      since: frame.tripwire.since,
      openedAt: frame.openedAt,
    },
    { kind: "ci_review_streak", count: 3, since: at(10), openedAt: at(31) },
  );
  expectSame(failures, "SIM-14 episodes after green", ticks.at(-1)?.episodes, []);
  return failures;
};

/** SIM-15: the third rerun of one head is refused with a typed result, and the override works. */
const sim15SameHeadRerunRefusal = (system: TripwireSystem): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const head = "head-1";
  const tick = (runs: number): EvaluateTripwiresInput => ({
    now: at(10 + runs * 10),
    threads: [
      {
        threadId: THREAD_A,
        pullRequests: [
          {
            pullRequestId: PULL_REQUEST,
            basis: "observed",
            runs: Array.from({ length: runs }, (_, index) =>
              checkRun(head, index + 1, "failure", 10 + index * 10),
            ),
          },
        ],
      },
    ],
  });
  const rerun = {
    kind: "ci_rerun",
    threadId: THREAD_A,
    pullRequestId: PULL_REQUEST,
    headSha: head,
  } as const;
  const decide = (
    runs: number,
    overrides: Partial<Omit<RepeatedEffectRequest, "input">> = {},
  ): TripwireEffectDecision =>
    system.decide({
      input: tick(runs),
      effect: rerun,
      refusal: "refuse_repeat",
      override: false,
      ...overrides,
    });
  const summary = (decision: TripwireEffectDecision) => ({
    outcome: decision.outcome,
    level: decision.tripwire?.level ?? null,
    count: decision.tripwire?.count ?? null,
  });
  expectSame(failures, "SIM-15 first rerun", summary(decide(1)), {
    outcome: "admitted",
    level: "clear",
    count: 1,
  });
  expectSame(failures, "SIM-15 second rerun", summary(decide(2)), {
    outcome: "admitted",
    level: "advised",
    count: 2,
  });
  const refused = decide(3);
  expectSame(failures, "SIM-15 third rerun", refused, {
    outcome: "refused",
    tripwire: {
      kind: "ci_review_streak",
      level: "open",
      threadId: THREAD_A,
      subjectKey: pullRequestSubjectKey(PULL_REQUEST),
      count: 3,
      threshold: 3,
      since: at(10),
      lastAdvanceAt: null,
      basis: "observed",
    },
    overridePath: "explicit_override",
  });
  try {
    decodeDecision(refused);
  } catch (error) {
    failures.push(`SIM-15 refusal is not a typed decision: ${String(error)}`);
  }
  const overridden = decide(3, { override: true });
  expectSame(failures, "SIM-15 override", summary(overridden), {
    outcome: "admitted_by_override",
    level: "open",
    count: 3,
  });
  // The overridden rerun happens and fails too: the streak is now open, with one Impact Frame.
  const afterOverride = runTicks(system, [tick(3), tick(4)]);
  expectSame(
    failures,
    "SIM-15 after the overridden rerun",
    afterOverride.map(({ tripwires, frames }) => ({
      level: findTripwire(
        tripwires,
        THREAD_A,
        "ci_review_streak",
        pullRequestSubjectKey(PULL_REQUEST),
      )?.level,
      frames: frames.length,
    })),
    [
      { level: "advised", frames: 0 },
      { level: "open", frames: 1 },
    ],
  );
  expectSame(failures, "SIM-15 refusal off", decide(3, { refusal: "off" }).outcome, "admitted");
  expectSame(
    failures,
    "SIM-15 another head while open",
    decide(4, { effect: { ...rerun, headSha: "head-2" } }).outcome,
    "admitted",
  );
  expectSame(
    failures,
    "SIM-15 another pull request while open",
    decide(4, { effect: { ...rerun, pullRequestId: "Jones-Systems/Jones-Code#2502" } }).outcome,
    "admitted",
  );
  return failures;
};

/** SIM-16: a coordinator calmly waiting three hours on twenty children trips nothing. */
const sim16CalmCoordinatorWait = (system: TripwireSystem): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const children = Array.from({ length: 20 }, (_, index) =>
    ThreadId.make(`thread-child-${String(index + 1).padStart(2, "0")}`),
  );
  const tick = (minutes: number): EvaluateTripwiresInput => ({
    now: at(minutes),
    threads: [
      {
        threadId: COORDINATOR,
        advances: observed([checkpoint("plan", 0, 2)]),
        delegations: {
          basis: "observed",
          admissions: children.map((child, index) => ({
            taskId: `task-${child}`,
            scopeKey: deriveScopeKey(PROJECT, "main", "builder", { task: `Lane ${index + 1}` }),
            admittedAt: at(1 + index * 0.2),
          })),
        },
        runtime: {
          basis: "observed",
          runs: [{ runId: "coordinator-run", startedAt: at(0), endedAt: null }],
          waits: [{ primary: "waiting_on_children", since: at(5), until: null }],
          pauses: [],
        },
        agentMessages: { basis: "observed", sent: [] },
      },
      ...children.map((child, index): TripwireThreadObservations => ({
        threadId: child,
        advances: observed([]),
        agentMessages: {
          basis: "observed",
          sent:
            minutes >= 30 + index
              ? [
                  {
                    messageId: `status-${index}`,
                    toThreadId: COORDINATOR,
                    sentAt: at(30 + index),
                    awaited: false,
                  },
                ]
              : [],
        },
      })),
    ],
  });
  const ticks = runTicks(
    system,
    Array.from({ length: 8 }, (_, index) => tick(5 + index * 30)),
  );
  nothingTrips(failures, "SIM-16", ticks);
  const clock = findTripwire(
    ticks.at(-1)?.tripwires ?? [],
    COORDINATOR,
    "stalled_advance",
    ACTIVE_CLOCK_SUBJECT_KEY,
  );
  expectSame(failures, "SIM-16 active clock", clock && { count: clock.count, basis: clock.basis }, {
    count: 0,
    basis: "observed",
  });
  return failures;
};

const exchange = (
  pairs: number,
  options: { readonly awaited?: boolean; readonly advanceAfterPair?: number } = {},
) => {
  const messages = Array.from({ length: pairs * 2 }, (_, index) => ({
    from: index % 2 === 0 ? THREAD_A : THREAD_B,
    message: {
      messageId: `message-${index + 1}`,
      toThreadId: index % 2 === 0 ? THREAD_B : THREAD_A,
      sentAt: at(10 + index * 2),
      awaited: options.awaited ?? false,
    },
  }));
  const advances =
    options.advanceAfterPair === undefined || options.advanceAfterPair >= pairs
      ? []
      : [checkpoint("progress", 10 + options.advanceAfterPair * 4 - 1)];
  const now = at(10 + pairs * 4);
  return {
    now,
    threads: [THREAD_A, THREAD_B].map((threadId): TripwireThreadObservations => ({
      threadId,
      advances: observed(threadId === THREAD_B ? advances : []),
      agentMessages: {
        basis: "observed",
        sent: messages.filter(({ from }) => from === threadId).map(({ message }) => message),
      },
    })),
  } satisfies EvaluateTripwiresInput;
};

/** SIM-17: three round trips with no advance open TW-4; an advance after the second clears it. */
const sim17MessageCycle = (system: TripwireSystem): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const subject = peerSubjectKey(THREAD_B);
  const plain = runTicks(system, [exchange(1), exchange(2), exchange(3)]);
  expectSame(failures, "SIM-17 levels", levelsOf(plain, THREAD_A, "message_cycle", subject), [
    "clear",
    "advised",
    "open",
  ]);
  expectSame(
    failures,
    "SIM-17 frames",
    plain.map(({ frames }) => frames.length),
    [0, 0, 1],
  );
  const advanced = runTicks(system, [
    exchange(1, { advanceAfterPair: 2 }),
    exchange(2, { advanceAfterPair: 2 }),
    exchange(3, { advanceAfterPair: 2 }),
  ]);
  expectSame(
    failures,
    "SIM-17 levels with an advance after the second round trip",
    levelsOf(advanced, THREAD_A, "message_cycle", subject),
    ["clear", "advised", "clear"],
  );
  expectSame(
    failures,
    "SIM-17 frames with an advance",
    advanced.flatMap(({ frames }) => frames).length,
    0,
  );
  // Awaited sends are RC-15 cycles, not TW-4.
  nothingTrips(failures, "SIM-17 awaited", runTicks(system, [exchange(3, { awaited: true })]));
  return failures;
};

/** SIM-18: a two-hour rate-limit pause inside a run does not run the active clock. */
const sim18RateLimitPause = (system: TripwireSystem): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const tick = (minutes: number, asWait: boolean): EvaluateTripwiresInput => ({
    now: at(minutes),
    threads: [
      {
        threadId: THREAD_A,
        advances: observed([checkpoint("start", 0)]),
        runtime: {
          basis: "observed",
          runs: [{ runId: "long-run", startedAt: at(0), endedAt: null }],
          waits: asWait
            ? [
                {
                  primary: "paused_rate_limit",
                  since: at(15),
                  until: minutes >= 135 ? at(135) : null,
                },
              ]
            : [],
          pauses: asWait
            ? []
            : [{ reason: "rate_limit", since: at(15), until: minutes >= 135 ? at(135) : null }],
        },
      },
    ],
  });
  for (const asWait of [false, true]) {
    const label = asWait ? "SIM-18 as a thread wait" : "SIM-18 as a run pause";
    const ticks = runTicks(
      system,
      [10, 15, 60, 120, 135, 145].map((minutes) => tick(minutes, asWait)),
    );
    nothingTrips(failures, label, ticks);
    const clock = findTripwire(
      ticks.at(-1)?.tripwires ?? [],
      THREAD_A,
      "stalled_advance",
      ACTIVE_CLOCK_SUBJECT_KEY,
    );
    expectSame(
      failures,
      `${label} active clock`,
      clock && { count: clock.count, basis: clock.basis },
      {
        count: 1,
        basis: "observed",
      },
    );
  }
  return failures;
};

export const SIMULATIONS = {
  "SIM-14": sim14ThreeRedHeadsThenGreen,
  "SIM-15": sim15SameHeadRerunRefusal,
  "SIM-16": sim16CalmCoordinatorWait,
  "SIM-17": sim17MessageCycle,
  "SIM-18": sim18RateLimitPause,
} as const;

// Planted faults: each reintroduces one plausible regression so the checks can prove they catch it.

const mapThreads = (
  input: EvaluateTripwiresInput,
  map: (thread: TripwireThreadObservations) => TripwireThreadObservations,
): EvaluateTripwiresInput => ({ ...input, threads: input.threads.map(map) });

const withEvaluate = (
  system: TripwireSystem,
  evaluate: TripwireSystem["evaluate"],
): TripwireSystem => ({
  evaluate,
  decide: system.decide,
  step: system.step,
});

/** Replaces one kind's results with those from a transformed input. */
const kindFrom = (
  system: TripwireSystem,
  kind: TripwireKind,
  transform: (input: EvaluateTripwiresInput) => EvaluateTripwiresInput,
): TripwireSystem =>
  withEvaluate(system, (input, config) => [
    ...system.evaluate(input, config).filter((tripwire) => tripwire.kind !== kind),
    ...system.evaluate(transform(input), config).filter((tripwire) => tripwire.kind === kind),
  ]);

const forgetAdvances = (input: EvaluateTripwiresInput) =>
  mapThreads(input, (thread) =>
    thread.advances === undefined
      ? thread
      : { ...thread, advances: { ...thread.advances, items: [] } },
  );

export const PLANTED_FAULTS = {
  greenDoesNotClear: (system: TripwireSystem) =>
    kindFrom(system, "ci_review_streak", (input) =>
      mapThreads(input, (thread) =>
        thread.pullRequests === undefined
          ? thread
          : {
              ...thread,
              pullRequests: thread.pullRequests.map((pullRequest) => ({
                ...pullRequest,
                runs: pullRequest.runs.filter(({ requiredState }) => requiredState !== "success"),
              })),
            },
      ),
    ),
  rerunsNotCounted: (system: TripwireSystem) =>
    kindFrom(system, "ci_review_streak", (input) =>
      mapThreads(input, (thread) =>
        thread.pullRequests === undefined
          ? thread
          : {
              ...thread,
              pullRequests: thread.pullRequests.map((pullRequest) => ({
                ...pullRequest,
                runs: pullRequest.runs.map((run) => ({ ...run, attempt: 1 })),
              })),
            },
      ),
    ),
  calmWaitsRunTheClock: (system: TripwireSystem) =>
    kindFrom(system, "stalled_advance", (input) =>
      mapThreads(input, (thread) =>
        thread.runtime === undefined
          ? thread
          : { ...thread, runtime: { ...thread.runtime, waits: [] } },
      ),
    ),
  pausesRunTheClock: (system: TripwireSystem) =>
    kindFrom(system, "stalled_advance", (input) =>
      mapThreads(input, (thread) =>
        thread.runtime === undefined
          ? thread
          : { ...thread, runtime: { ...thread.runtime, pauses: [] } },
      ),
    ),
  advancesIgnoredByStall: (system: TripwireSystem) =>
    kindFrom(system, "stalled_advance", forgetAdvances),
  advancesIgnoredByCycles: (system: TripwireSystem) =>
    kindFrom(system, "message_cycle", forgetAdvances),
  awaitedSendsCounted: (system: TripwireSystem) =>
    kindFrom(system, "message_cycle", (input) =>
      mapThreads(input, (thread) =>
        thread.agentMessages === undefined
          ? thread
          : {
              ...thread,
              agentMessages: {
                ...thread.agentMessages,
                sent: thread.agentMessages.sent.map((message) => ({ ...message, awaited: false })),
              },
            },
      ),
    ),
  tripsOnUnknownBasis: (system: TripwireSystem) =>
    withEvaluate(system, (input, config) =>
      system
        .evaluate(input, config)
        .map((tripwire) =>
          tripwire.basis === "unknown"
            ? { ...tripwire, level: tripwireLevelFor(tripwire.count, tripwire.threshold) }
            : tripwire,
        ),
    ),
  leaksExcessFields: (system: TripwireSystem) =>
    withEvaluate(system, (input, config) =>
      system.evaluate(input, config).map((tripwire) => {
        const source = input.threads.find(({ threadId }) => threadId === tripwire.threadId) as
          | { readonly title?: unknown }
          | undefined;
        return typeof source?.title === "string"
          ? { ...tripwire, subjectKey: `${tripwire.subjectKey}:${source.title}` }
          : tripwire;
      }),
    ),
  leaksIntoDecisions: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    decide: (request) => {
      const decision = system.decide(request);
      const title = (request.effect as { readonly title?: unknown }).title;
      return typeof title === "string" && decision.tripwire !== null
        ? ({
            ...decision,
            tripwire: {
              ...decision.tripwire,
              subjectKey: `${decision.tripwire.subjectKey}:${title}`,
            },
          } as TripwireEffectDecision)
        : decision;
    },
  }),
  framesEveryOpenTick: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    step: (episodes, tripwires, at) => ({
      episodes: system.step(episodes, tripwires, at).episodes,
      frames: tripwires
        .filter(({ level, basis }) => level === "open" && basis === "observed")
        .map((tripwire) => ({ tripwire, openedAt: at })),
    }),
  }),
  framesOnAdvised: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    step: (episodes, tripwires, at) => {
      const step = system.step(episodes, tripwires, at);
      const advised = tripwires
        .filter(({ level, basis }) => level === "advised" && basis === "observed")
        .map((tripwire) => ({ tripwire, openedAt: at }));
      return { ...step, frames: [...step.frames, ...advised] };
    },
  }),
  unknownEndsEpisode: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    step: (episodes, tripwires, at) =>
      system.step(
        episodes,
        tripwires.map((tripwire) =>
          tripwire.basis === "unknown" ? { ...tripwire, basis: "observed", count: 0 } : tripwire,
        ),
        at,
      ),
  }),
  overrideIgnored: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    decide: (request) => system.decide({ ...request, override: false }),
  }),
  refusalIgnoresMode: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    decide: (request) => system.decide({ ...request, refusal: "refuse_repeat" }),
  }),
  refusesWhenAdvised: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    decide: (request) => {
      const decision = system.decide(request);
      return decision.outcome === "admitted" &&
        request.refusal === "refuse_repeat" &&
        decision.tripwire?.level === "advised"
        ? { outcome: "refused", tripwire: decision.tripwire, overridePath: "explicit_override" }
        : decision;
    },
  }),
  refusesOtherEffects: (system: TripwireSystem): TripwireSystem => ({
    ...system,
    decide: (request) => {
      const decision = system.decide(request);
      const open = system
        .evaluate(request.input, request.config)
        .find(
          (tripwire) =>
            tripwire.threadId === request.effect.threadId &&
            tripwire.level === "open" &&
            tripwire.basis === "observed",
        );
      return decision.outcome === "admitted" &&
        request.refusal === "refuse_repeat" &&
        !request.override &&
        open !== undefined
        ? { outcome: "refused", tripwire: open, overridePath: "explicit_override" }
        : decision;
    },
  }),
} as const satisfies Record<string, (system: TripwireSystem) => TripwireSystem>;
