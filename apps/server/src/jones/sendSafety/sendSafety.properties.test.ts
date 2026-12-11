import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import {
  isValidGraceMs,
  stepGraceWindow,
  type GraceEvent,
  type GraceStep,
  type GraceWindowState,
} from "./sendGraceWindow.ts";
import {
  DICTATION_SETTLE_MS,
  classifyWrongMessageCorrection,
  evaluateSendSafety,
  type SendDraft,
  type SendSafetyVerdict,
} from "./sendSafetyGuard.ts";
import {
  CONFIG_VARIANTS,
  CORRECTION_CASES,
  DRAFT_VARIANTS,
  OTHER_THREAD,
  SEND_IDS,
  T0,
  draftOf,
  eventsOf,
  runEvents,
  seededOps,
  traceViolation,
  type RawOp,
  type Step,
} from "./sendSafety.testkit.ts";

// Fixed seed: every run explores the same sequences, so a failure always replays.
const SEED = 0x5e_4d23;
const check = (runs: number) => ({ arbitrary: { seed: SEED, runs }, timeout: 30_000 });

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const rawOp = Arbitrary.map(
  Arbitrary.all([
    int(0, 8),
    int(0, SEND_IDS.length - 1),
    int(0, DRAFT_VARIANTS.length - 1),
    int(0, 5),
    int(0, 8_000),
  ]),
  ([op, id, draft, time, delta]): RawOp => ({ op, id, draft, time, delta }),
);
const ops = Arbitrary.array(rawOp, { maxLength: 40 });
const config = Arbitrary.map(
  int(0, CONFIG_VARIANTS.length - 1),
  (index) => CONFIG_VARIANTS[index]!,
);

const dispatchList = (steps: ReadonlyArray<{ readonly step: GraceStep }>) =>
  steps.flatMap(({ step }) =>
    step.effects.flatMap((effect) =>
      effect.type === "dispatch" ? [`${effect.sendId}@${effect.commitAt}:${effect.text}`] : [],
    ),
  );
const snapshot = (state: GraceWindowState | undefined) =>
  state === undefined
    ? null
    : JSON.stringify({
        ...state,
        settled: [...state.settled].toSorted(([a], [b]) => (a < b ? -1 : 1)),
      });

describe("send grace window invariants (properties)", () => {
  it.prop(
    "every generated sequence keeps every invariant",
    [config, ops],
    ([grace, raw]) => {
      assert.isNull(traceViolation(runEvents(grace, eventsOf(grace, raw))));
    },
    check(3_000),
  );

  it.prop(
    "the same events always give the same effects and state",
    [config, ops],
    ([grace, raw]) => {
      const events = eventsOf(grace, raw);
      const first = runEvents(grace, events);
      const second = runEvents(grace, events);
      assert.deepStrictEqual(dispatchList(first), dispatchList(second));
      assert.strictEqual(snapshot(first.at(-1)?.step.state), snapshot(second.at(-1)?.step.state));
    },
    check(500),
  );

  it.prop(
    "extra ticks between events change neither what is sent nor the final state",
    [config, ops, Arbitrary.array(int(0, 1_000), { minLength: 40, maxLength: 40 })],
    ([grace, raw, fractions]) => {
      const events = eventsOf(grace, raw);
      const ticked: Array<GraceEvent> = [];
      let latest: number | null = null;
      events.forEach((event, index) => {
        if (latest !== null && Number.isFinite(event.now) && event.now > latest) {
          const fraction = fractions[index % fractions.length]! / 1_000;
          ticked.push({ type: "tick", now: latest + Math.floor((event.now - latest) * fraction) });
        }
        ticked.push(event);
        if (Number.isFinite(event.now)) latest = Math.max(latest ?? event.now, event.now);
      });
      const base = runEvents(grace, events);
      const withTicks = runEvents(grace, ticked);
      assert.isNull(traceViolation(withTicks));
      assert.deepStrictEqual(dispatchList(withTicks), dispatchList(base));
      assert.strictEqual(snapshot(withTicks.at(-1)?.step.state), snapshot(base.at(-1)?.step.state));
    },
    check(1_000),
  );

  it.prop(
    "retrying every request at once never sends twice or changes the outcome",
    [config, ops],
    ([grace, raw]) => {
      const events = eventsOf(grace, raw);
      const retried = events.flatMap((event) => [event, event]);
      const base = runEvents(grace, events);
      const doubled = runEvents(grace, retried);
      assert.isNull(traceViolation(doubled));
      assert.deepStrictEqual(dispatchList(doubled), dispatchList(base));
      assert.strictEqual(snapshot(doubled.at(-1)?.step.state), snapshot(base.at(-1)?.step.state));
    },
    check(1_000),
  );
});

// Planted faults are plausible wrong implementations. Each must break an invariant on this fixed
// corpus; one that slipped through would show the invariants cannot fail.
const arm = (now: number, sendId: string, draft: SendDraft = draftOf(), bypassGrace?: boolean) =>
  (bypassGrace === undefined
    ? { type: "arm", now, sendId, draft }
    : { type: "arm", now, sendId, draft, bypassGrace }) satisfies GraceEvent;
const ctl = (type: "cancel" | "edit" | "hold" | "resume", now: number, sendId: string) =>
  ({ type, now, sendId }) satisfies GraceEvent;
const tick = (now: number) => ({ type: "tick", now }) satisfies GraceEvent;

const SCENARIOS: ReadonlyArray<{
  readonly config: (typeof CONFIG_VARIANTS)[number];
  readonly events: ReadonlyArray<GraceEvent>;
}> = [
  {
    config: {},
    events: [
      arm(T0, "a"),
      tick(T0 + 2_999),
      tick(T0 + 3_000),
      tick(T0 + 3_001),
      ctl("cancel", T0 + 3_002, "a"),
      ctl("edit", T0 + 3_003, "a"),
      arm(T0 + 3_004, "a"),
      tick(T0 + 9_000),
    ],
  },
  { config: {}, events: [arm(T0, "a"), ctl("cancel", T0 + 2_999, "a"), tick(T0 + 9_000)] },
  { config: {}, events: [arm(T0, "a"), ctl("cancel", T0 + 3_000, "a")] },
  { config: {}, events: [arm(T0, "a"), ctl("edit", T0 + 2_999, "a")] },
  {
    config: {},
    events: [
      arm(T0, "a"),
      ctl("hold", T0 + 1_000, "a"),
      tick(T0 + 999_999),
      ctl("resume", T0 + 1_000_000, "a"),
      tick(T0 + 1_001_999),
      tick(T0 + 1_002_000),
    ],
  },
  { config: {}, events: [arm(T0, "a"), arm(T0 + 1, "a"), tick(T0 + 3_000)] },
  { config: {}, events: [arm(T0, "a", draftOf({ composerThreadId: OTHER_THREAD }), true)] },
  { config: { typedGraceMs: 0 }, events: [arm(T0, "a"), tick(T0 + 1)] },
  { config: {}, events: [arm(T0, "a"), tick(Number.NaN), tick(Number.POSITIVE_INFINITY)] },
  { config: {}, events: [arm(T0, "a"), ctl("cancel", T0 + 10, "b"), tick(T0 + 3_000)] },
  { config: {}, events: [arm(T0, "a"), tick(T0 + 2_000), ctl("hold", T0 + 100, "a")] },
  {
    config: {},
    events: [arm(T0, "a"), arm(T0 + 1_000, "fix", draftOf({ text: "Wrong message. Run lint." }))],
  },
  {
    config: {},
    events: [arm(T0, "a"), arm(T0 + 1_000, "fix", draftOf({ text: "wrong message" }))],
  },
  {
    config: {},
    events: [
      arm(T0, "a", draftOf({ origin: "dictated", msSinceLastDictationFinal: 10 })),
      ctl("resume", T0 + 50, "a"),
      tick(T0 + 10_000),
    ],
  },
];

const corpus = [
  ...SCENARIOS,
  ...seededOps(SEED, 200, 30).map((raw, index) => {
    const grace = CONFIG_VARIANTS[index % CONFIG_VARIANTS.length]!;
    return { config: grace, events: eventsOf(grace, raw) };
  }),
];

const live = (state: GraceWindowState, sendId: string) =>
  state.pending?.sendId === sendId && !state.settled.has(sendId);
const armedCommitAt = (state: GraceWindowState) =>
  state.status === "armed" ? (state.pending?.commitAt ?? null) : null;
const real = stepGraceWindow;

const reducerFaults: Record<string, Step> = {
  "commits one millisecond early": (state, event) => {
    const commitAt = armedCommitAt(state);
    return commitAt !== null && event.now === commitAt - 1
      ? real({ ...state, pending: { ...state.pending!, commitAt: commitAt - 1 } }, event)
      : real(state, event);
  },
  "lets a Cancel at commitAt win": (state, event) => {
    const commitAt = armedCommitAt(state);
    return (event.type === "cancel" || event.type === "edit") &&
      commitAt !== null &&
      event.now >= commitAt &&
      live(state, event.sendId)
      ? real({ ...state, pending: { ...state.pending!, commitAt: event.now + 1 } }, event)
      : real(state, event);
  },
  "commits a held send on a tick": (state, event) =>
    event.type === "tick" && state.status === "held" && Number.isFinite(event.now)
      ? real(
          { ...state, status: "armed", pending: { ...state.pending!, commitAt: event.now } },
          event,
        )
      : real(state, event),
  "forgets settled send ids when arming": (state, event) =>
    real(event.type === "arm" ? { ...state, settled: new Map() } : state, event),
  "restarts the countdown on a retried arm": (state, event) =>
    event.type === "arm" && live(state, event.sendId)
      ? real({ ...state, status: "idle", pending: null }, event)
      : real(state, event),
  "ignores a cross-thread mismatch": (state, event) =>
    real(
      state,
      event.type === "arm"
        ? { ...event, draft: { ...event.draft, composerThreadId: event.draft.targetThreadId } }
        : event,
    ),
  "honours a configured zero window": (state, event) =>
    real(
      state,
      event.type === "arm" &&
        event.draft.origin !== "dictated" &&
        !isValidGraceMs(state.config.typedGraceMs)
        ? { ...event, bypassGrace: true }
        : event,
    ),
  "sends on Cancel": (state, event) =>
    event.type === "cancel" && state.status === "armed" && live(state, event.sendId)
      ? real(
          { ...state, pending: { ...state.pending!, commitAt: state.clock ?? event.now } },
          {
            type: "tick",
            now: Math.max(state.clock ?? event.now, event.now),
          },
        )
      : real(state, event),
  "drops the draft on Edit": (state, event) => {
    const step = real(state, event);
    return { ...step, effects: step.effects.filter((effect) => effect.type !== "restore_draft") };
  },
  "swallows a late Cancel": (state, event) => {
    const step = real(state, event);
    return step.outcome.type === "refused" && step.outcome.reason === "already_committed"
      ? { ...step, outcome: { type: "unchanged", status: step.state.status } }
      : step;
  },
  "resumes with no time left": (state, event) =>
    event.type === "resume" && state.status === "held" && live(state, event.sendId)
      ? real({ ...state, pending: { ...state.pending!, remainingMs: 0 } }, event)
      : real(state, event),
  "trusts a non-finite clock": (state, event) =>
    real(state, Number.isFinite(event.now) ? event : { ...event, now: Number.MAX_SAFE_INTEGER }),
  "cancels whatever is pending": (state, event) =>
    event.type === "cancel" && state.pending !== null
      ? real(state, { ...event, sendId: state.pending.sendId })
      : real(state, event),
  "lets the clock run backwards": (state, event) =>
    real(
      state.clock !== null && event.now < state.clock ? { ...state, clock: null } : state,
      event,
    ),
  "sends the correction phrase with the replacement": (state, event) => {
    const step = real(state, event);
    const pending = step.state.pending;
    return event.type === "arm" && pending?.sendId === event.sendId && pending.supersedes !== null
      ? { ...step, state: { ...step.state, pending: { ...pending, text: event.draft.text } } }
      : step;
  },
  "dispatches a committed send again on the next tick": (state, event) => {
    const step = real(state, event);
    const last = state.last;
    return event.type === "tick" && state.status === "committed" && last !== null
      ? {
          ...step,
          effects: [
            ...step.effects,
            {
              type: "dispatch",
              sendId: last.sendId,
              threadId: "thread-a",
              text: "",
              origin: "typed",
              commitAt: last.at,
              supersedes: null,
            },
          ],
        }
      : step;
  },
  "auto-confirms a guard hold": (state, event) => {
    const step = real(state, event);
    return event.type === "arm" && step.state.status === "held"
      ? real(step.state, { type: "resume", now: event.now, sendId: event.sendId })
      : step;
  },
};

type Classify = typeof classifyWrongMessageCorrection;
const classifierFaults: Record<string, Classify> = {
  "strips leading quotes and markup": (text) =>
    classifyWrongMessageCorrection(text.replace(/^[\s"'“‘`>*]+/u, "")),
  "reads a question as a correction": (text) =>
    classifyWrongMessageCorrection(text.replace(/\?/gu, ".")),
  "matches the phrase anywhere": (text) => {
    const index = text.toLowerCase().indexOf("wrong message");
    return classifyWrongMessageCorrection(index < 0 ? text : text.slice(index));
  },
  "accepts the phrase run into other words": (text) =>
    classifyWrongMessageCorrection(text.replace(/^(\s*wrong\s+message)(?=[ a-z-])/iu, "$1.")),
  "keeps the phrase in the replacement": (text) => {
    const result = classifyWrongMessageCorrection(text);
    return result.kind === "replacement" ? { ...result, replacementText: text.trim() } : result;
  },
};

const GUARD_CASES: ReadonlyArray<readonly [SendDraft, SendSafetyVerdict["decision"], boolean]> = [
  [draftOf(), "allow", true],
  [draftOf({ text: "\u200B\u200D" }), "hold", false],
  [draftOf({ composerThreadId: OTHER_THREAD }), "refuse", false],
  [draftOf({ origin: "dictated", msSinceLastDictationFinal: null }), "hold", true],
  [draftOf({ origin: "dictated", msSinceLastDictationFinal: DICTATION_SETTLE_MS }), "allow", true],
  [
    draftOf({ origin: "dictated", msSinceLastDictationFinal: DICTATION_SETTLE_MS - 1 }),
    "hold",
    true,
  ],
  [draftOf({ origin: "dictated", msSinceLastDictationFinal: -5 }), "hold", true],
  [draftOf({ hasTrailingDictationMarker: true, msSinceLastDictationFinal: 5_000 }), "hold", true],
  [
    draftOf({
      text: "Merge the pull request when green",
      previousDraftPrefix: "Merge the pull request",
    }),
    "hold",
    true,
  ],
];

const guardViolation = (evaluate: typeof evaluateSendSafety) =>
  GUARD_CASES.some(([draft, decision, confirmable]) => {
    const verdict = evaluate(draft);
    if (verdict.decision !== decision) return true;
    return verdict.decision === "hold" && verdict.confirmable !== confirmable;
  });

const guardFaults: Record<string, typeof evaluateSendSafety> = {
  "counts invisible characters as content": (draft) =>
    evaluateSendSafety({ ...draft, text: draft.text.replace(/\u200B/gu, "x") }),
  "trusts dictation that never finished": (draft) =>
    evaluateSendSafety(
      draft.msSinceLastDictationFinal === null
        ? { ...draft, msSinceLastDictationFinal: 60_000 }
        : draft,
    ),
  "ignores the composer's thread": (draft) =>
    evaluateSendSafety({ ...draft, composerThreadId: draft.targetThreadId }),
  "lets an empty draft be confirmed": (draft) => {
    const verdict = evaluateSendSafety(draft);
    return verdict.decision === "hold" ? { ...verdict, confirmable: true } : verdict;
  },
  "settles dictation one millisecond early": (draft) =>
    evaluateSendSafety(
      draft.msSinceLastDictationFinal === DICTATION_SETTLE_MS - 1
        ? { ...draft, msSinceLastDictationFinal: DICTATION_SETTLE_MS }
        : draft,
    ),
  "trusts a negative dictation clock": (draft) =>
    evaluateSendSafety(
      (draft.msSinceLastDictationFinal ?? 0) < 0
        ? { ...draft, msSinceLastDictationFinal: 10_000 }
        : draft,
    ),
  "misses a composer still holding the last message": (draft) =>
    evaluateSendSafety({ ...draft, previousDraftPrefix: null }),
};

describe("send safety invariants fail closed on planted faults", () => {
  it("the corpus satisfies every invariant against the real implementation", () => {
    for (const { config: grace, events } of corpus) {
      assert.isNull(traceViolation(runEvents(grace, events)));
    }
    for (const [text, expected] of CORRECTION_CASES) {
      assert.deepStrictEqual(classifyWrongMessageCorrection(text), expected, text);
    }
    assert.isFalse(guardViolation(evaluateSendSafety));
  });

  it("plants at least ten faults", () => {
    assert.isAtLeast(
      Object.keys(reducerFaults).length +
        Object.keys(classifierFaults).length +
        Object.keys(guardFaults).length,
      10,
    );
  });

  it.each(Object.entries(reducerFaults))("catches a grace window that %s", (_, fault) => {
    assert.isTrue(
      corpus.some(
        ({ config: grace, events }) => traceViolation(runEvents(grace, events, fault)) !== null,
      ),
    );
  });

  it.each(Object.entries(classifierFaults))(
    "catches a correction classifier that %s",
    (_, fault) => {
      assert.isTrue(
        CORRECTION_CASES.some(
          ([text, expected]) => JSON.stringify(fault(text)) !== JSON.stringify(expected),
        ),
      );
    },
  );

  it.each(Object.entries(guardFaults))("catches a guard that %s", (_, fault) => {
    assert.isTrue(guardViolation(fault));
  });
});
