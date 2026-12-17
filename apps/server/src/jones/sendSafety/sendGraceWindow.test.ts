import { assert, describe, it } from "@effect/vitest";

import {
  DEFAULT_DICTATED_GRACE_MS,
  DEFAULT_GRACE_CONFIG,
  DEFAULT_TYPED_GRACE_MS,
  MAX_GRACE_MS,
  MIN_GRACE_MS,
  initialGraceWindow,
  resolveGraceMs,
  stepGraceWindow,
  type GraceEffect,
  type GraceEvent,
  type GraceWindowState,
} from "./sendGraceWindow.ts";
import type { SendDraft } from "./sendSafetyGuard.ts";
import {
  OTHER_THREAD,
  T0,
  THREAD,
  draftOf,
  runEvents,
  traceViolation,
} from "./sendSafety.testkit.ts";

const TEXT = "Please run the focused server tests.";

const arm = (now: number, sendId: string, draft: SendDraft = draftOf(), bypassGrace?: boolean) =>
  (bypassGrace === undefined
    ? { type: "arm", now, sendId, draft }
    : { type: "arm", now, sendId, draft, bypassGrace }) satisfies GraceEvent;
const control = (type: "cancel" | "edit" | "hold" | "resume", now: number, sendId: string) =>
  ({ type, now, sendId }) satisfies GraceEvent;
const tick = (now: number) => ({ type: "tick", now }) satisfies GraceEvent;

/** Runs events, asserting every invariant on the way, and returns the final step. */
const run = (events: ReadonlyArray<GraceEvent>, state: GraceWindowState = initialGraceWindow()) => {
  let current = state;
  let last = null as ReturnType<typeof stepGraceWindow> | null;
  const effects: Array<GraceEffect> = [];
  for (const event of events) {
    last = stepGraceWindow(current, event);
    effects.push(...last.effects);
    current = last.state;
  }
  assert.isNull(traceViolation(runEvents(state.config, events)));
  return { step: last!, state: current, effects };
};

const dispatched = (effects: ReadonlyArray<GraceEffect>) =>
  effects.filter((effect) => effect.type === "dispatch").map((effect) => effect.sendId);

describe("resolveGraceMs", () => {
  it("uses 3 s typed and pasted, the configured dictated window, and 0 only on explicit bypass", () => {
    assert.strictEqual(resolveGraceMs("typed", DEFAULT_GRACE_CONFIG, undefined), 3_000);
    assert.strictEqual(resolveGraceMs("pasted", DEFAULT_GRACE_CONFIG, false), 3_000);
    assert.strictEqual(resolveGraceMs("dictated", DEFAULT_GRACE_CONFIG, undefined), 5_000);
    const config = { typedGraceMs: 2_000, dictatedGraceMs: 8_000 };
    assert.strictEqual(resolveGraceMs("typed", config, undefined), 2_000);
    assert.strictEqual(resolveGraceMs("dictated", config, undefined), 8_000);
    for (const origin of ["typed", "dictated", "pasted"] as const) {
      assert.strictEqual(resolveGraceMs(origin, config, true), 0);
      // A decoded truthy non-boolean is not an explicit bypass.
      assert.notStrictEqual(resolveGraceMs(origin, config, "true" as never), 0);
      assert.notStrictEqual(resolveGraceMs(origin, config, 1 as never), 0);
    }
  });

  it("ignores a configured window outside the allowed range rather than shortening it", () => {
    for (const bad of [0, -1, MIN_GRACE_MS - 1, MAX_GRACE_MS + 1, 1.5e3 + 0.5, Number.NaN]) {
      const config = { typedGraceMs: bad, dictatedGraceMs: bad };
      assert.strictEqual(resolveGraceMs("typed", config, undefined), DEFAULT_TYPED_GRACE_MS);
      assert.strictEqual(resolveGraceMs("dictated", config, undefined), DEFAULT_DICTATED_GRACE_MS);
    }
    const edges = { typedGraceMs: MIN_GRACE_MS, dictatedGraceMs: MAX_GRACE_MS };
    assert.strictEqual(resolveGraceMs("typed", edges, undefined), MIN_GRACE_MS);
    assert.strictEqual(resolveGraceMs("dictated", edges, undefined), MAX_GRACE_MS);
  });
});

describe("stepGraceWindow countdown", () => {
  it("arms a typed send for exactly 3 s and asks to be woken then", () => {
    const { step } = run([arm(T0, "a")]);
    assert.deepStrictEqual(step.outcome, { type: "accepted", from: "idle", to: "armed" });
    assert.strictEqual(step.state.pending?.commitAt, T0 + 3_000);
    assert.deepStrictEqual(step.effects, [{ type: "wake_at", sendId: "a", at: T0 + 3_000 }]);
  });

  it("does not commit at commitAt - 1, commits at commitAt, and only once by commitAt + 1", () => {
    const commitAt = T0 + 3_000;
    const early = run([arm(T0, "a"), tick(commitAt - 1)]);
    assert.strictEqual(early.state.status, "armed");
    assert.deepStrictEqual(dispatched(early.effects), []);

    const exact = run([arm(T0, "a"), tick(commitAt - 1), tick(commitAt)]);
    assert.strictEqual(exact.state.status, "committed");
    assert.deepStrictEqual(exact.step.effects, [
      {
        type: "dispatch",
        sendId: "a",
        threadId: THREAD,
        text: TEXT,
        origin: "typed",
        commitAt,
        supersedes: null,
      },
    ]);
    assert.deepStrictEqual(exact.state.last, {
      sendId: "a",
      outcome: "committed",
      at: commitAt,
      by: null,
    });

    const after = run([arm(T0, "a"), tick(commitAt), tick(commitAt + 1), tick(commitAt + 10_000)]);
    assert.deepStrictEqual(dispatched(after.effects), ["a"]);
    assert.deepStrictEqual(after.step.outcome, { type: "unchanged", status: "committed" });
  });

  it("records a late-observed commit at its commitAt", () => {
    const { state } = run([arm(T0, "a"), tick(T0 + 60_000)]);
    assert.strictEqual(state.last?.at, T0 + 3_000);
  });

  it("uses the dictated window for dictated drafts", () => {
    const dictated = draftOf({ origin: "dictated", msSinceLastDictationFinal: 2_000 });
    const { state } = run([arm(T0, "a", dictated)]);
    assert.strictEqual(state.pending?.commitAt, T0 + DEFAULT_DICTATED_GRACE_MS);
    const configured = run(
      [arm(T0, "a", dictated)],
      initialGraceWindow({ dictatedGraceMs: 7_500 }),
    );
    assert.strictEqual(configured.state.pending?.commitAt, T0 + 7_500);
  });

  it("commits within the arm step only on explicit bypass", () => {
    const { step } = run([arm(T0, "a", draftOf(), true)]);
    assert.deepStrictEqual(step.outcome, { type: "accepted", from: "idle", to: "committed" });
    assert.deepStrictEqual(dispatched(step.effects), ["a"]);
    const zero = run([arm(T0, "a")], initialGraceWindow({ typedGraceMs: 0 }));
    assert.strictEqual(zero.state.status, "armed");
    assert.strictEqual(zero.state.pending?.commitAt, T0 + DEFAULT_TYPED_GRACE_MS);
  });
});

describe("stepGraceWindow cancel and edit", () => {
  it("cancels cleanly at commitAt - 1 and never sends afterwards", () => {
    const { state, effects } = run([
      arm(T0, "a"),
      control("cancel", T0 + 2_999, "a"),
      tick(T0 + 3_000),
      tick(T0 + 100_000),
    ]);
    assert.strictEqual(state.status, "cancelled");
    assert.deepStrictEqual(dispatched(effects), []);
    assert.deepStrictEqual(state.last, {
      sendId: "a",
      outcome: "cancelled",
      at: T0 + 2_999,
      by: null,
    });
  });

  it("returns the draft to the composer on Edit at commitAt - 1, sending nothing", () => {
    const draft = draftOf({ text: "Deploy to production now" });
    const { step, effects } = run([arm(T0, "a", draft), control("edit", T0 + 2_999, "a")]);
    assert.deepStrictEqual(step.outcome, { type: "accepted", from: "armed", to: "editing" });
    assert.deepStrictEqual(step.effects, [
      { type: "restore_draft", sendId: "a", text: "Deploy to production now" },
    ]);
    assert.deepStrictEqual(dispatched(effects), []);
  });

  it("refuses Cancel and Edit at or after commitAt as already committed, keeping history", () => {
    for (const late of [T0 + 3_000, T0 + 3_001, T0 + 50_000]) {
      for (const type of ["cancel", "edit"] as const) {
        // Not ticked first: the commit falls due inside the late request's own step.
        const { step, state, effects } = run([arm(T0, "a"), control(type, late, "a")]);
        assert.deepStrictEqual(dispatched(effects), ["a"]);
        assert.strictEqual(step.outcome.type, "refused");
        assert.strictEqual(
          step.outcome.type === "refused" && step.outcome.reason,
          "already_committed",
        );
        assert.strictEqual(state.status, "committed");
        assert.deepStrictEqual(state.settled.get("a"), {
          sendId: "a",
          outcome: "committed",
          at: T0 + 3_000,
          by: null,
        });
      }
    }
  });

  it("refuses requests for a cancelled or edited send with its outcome", () => {
    const cancelled = run([
      arm(T0, "a"),
      control("cancel", T0 + 1, "a"),
      control("edit", T0 + 2, "a"),
    ]);
    assert.strictEqual(
      cancelled.step.outcome.type === "refused" && cancelled.step.outcome.reason,
      "already_cancelled",
    );
    const edited = run([
      arm(T0, "a"),
      control("edit", T0 + 1, "a"),
      control("resume", T0 + 2, "a"),
    ]);
    assert.strictEqual(
      edited.step.outcome.type === "refused" && edited.step.outcome.reason,
      "already_editing",
    );
  });

  it("refuses a request naming another send id and leaves the pending send alone", () => {
    const { step, state, effects } = run([
      arm(T0, "a"),
      control("cancel", T0 + 10, "zzz"),
      tick(T0 + 3_000),
    ]);
    assert.deepStrictEqual(dispatched(effects), ["a"]);
    assert.strictEqual(state.status, "committed");
    const refused = stepGraceWindow(run([arm(T0, "a")]).state, control("edit", T0 + 1, "b"));
    assert.deepStrictEqual(refused.outcome, {
      type: "refused",
      reason: "unknown_send",
      sendId: "b",
    });
    assert.strictEqual(step.outcome.type, "accepted");
  });
});

describe("stepGraceWindow hold and resume", () => {
  it("pauses indefinitely and resumes with the countdown it had left", () => {
    const held = run([arm(T0, "a"), control("hold", T0 + 1_000, "a"), tick(T0 + 3_600_000)]);
    assert.strictEqual(held.state.status, "held");
    assert.deepStrictEqual(dispatched(held.effects), []);
    assert.strictEqual(held.state.pending?.remainingMs, 2_000);
    assert.strictEqual(held.state.pending?.heldBy, "owner");

    const resumeAt = T0 + 3_600_000;
    const resumed = run([
      arm(T0, "a"),
      control("hold", T0 + 1_000, "a"),
      control("resume", resumeAt, "a"),
      tick(resumeAt + 1_999),
    ]);
    assert.strictEqual(resumed.state.status, "armed");
    assert.strictEqual(resumed.state.pending?.commitAt, resumeAt + 2_000);
    assert.deepStrictEqual(dispatched(resumed.effects), []);
    const committed = stepGraceWindow(resumed.state, tick(resumeAt + 2_000));
    assert.deepStrictEqual(dispatched(committed.effects), ["a"]);
  });

  it("holds at commitAt - 1 with one millisecond left, and cannot hold a send that fell due", () => {
    const edge = run([arm(T0, "a"), control("hold", T0 + 2_999, "a")]);
    assert.strictEqual(edge.state.pending?.remainingMs, 1);
    const late = run([arm(T0, "a"), control("hold", T0 + 3_000, "a")]);
    assert.strictEqual(
      late.step.outcome.type === "refused" && late.step.outcome.reason,
      "already_committed",
    );
    assert.deepStrictEqual(dispatched(late.effects), ["a"]);
  });

  it("cancels or edits a held send", () => {
    const cancelled = run([
      arm(T0, "a"),
      control("hold", T0 + 1, "a"),
      control("cancel", T0 + 999_999, "a"),
      tick(T0 + 9_999_999),
    ]);
    assert.strictEqual(cancelled.state.status, "cancelled");
    assert.deepStrictEqual(dispatched(cancelled.effects), []);
    const edited = run([arm(T0, "a"), control("hold", T0 + 1, "a"), control("edit", T0 + 2, "a")]);
    assert.strictEqual(edited.state.status, "editing");
  });

  it("treats a repeated Hold or Resume as unchanged", () => {
    const twice = run([arm(T0, "a"), control("hold", T0 + 1, "a"), control("hold", T0 + 500, "a")]);
    assert.deepStrictEqual(twice.step.outcome, { type: "unchanged", status: "held" });
    assert.strictEqual(twice.state.pending?.remainingMs, 2_999);
    const resumed = run([arm(T0, "a"), control("resume", T0 + 1, "a")]);
    assert.deepStrictEqual(resumed.step.outcome, { type: "unchanged", status: "armed" });
    assert.strictEqual(resumed.state.pending?.commitAt, T0 + 3_000);
  });
});

describe("stepGraceWindow guard and corrections", () => {
  it("refuses to arm a cross-thread draft, even with bypass", () => {
    for (const bypass of [undefined, true]) {
      const { step, effects } = run([
        arm(T0, "a", draftOf({ composerThreadId: OTHER_THREAD }), bypass),
      ]);
      assert.deepStrictEqual(step.outcome, {
        type: "refused",
        reason: "guard_refused",
        guardReasons: ["cross_thread_mismatch"],
      });
      assert.strictEqual(step.state.status, "idle");
      assert.deepStrictEqual(effects, []);
    }
  });

  it("refuses to arm an empty draft", () => {
    const { step } = run([arm(T0, "a", draftOf({ text: " \u200B " }), true)]);
    assert.deepStrictEqual(step.outcome, {
      type: "refused",
      reason: "guard_hold",
      guardReasons: ["empty_draft"],
    });
  });

  it("holds a confirmable guard hold until the owner resumes it, then runs the full window", () => {
    const dictating = draftOf({
      origin: "dictated",
      text: "Run lint",
      msSinceLastDictationFinal: 100,
    });
    const held = run([arm(T0, "a", dictating), tick(T0 + 999_999)]);
    assert.strictEqual(held.state.status, "held");
    assert.strictEqual(held.state.pending?.heldBy, "guard");
    assert.deepStrictEqual(held.state.pending?.guardReasons, ["dictation_settling"]);
    assert.deepStrictEqual(dispatched(held.effects), []);
    const resumed = stepGraceWindow(held.state, control("resume", T0 + 1_000_000, "a"));
    assert.strictEqual(resumed.state.pending?.commitAt, T0 + 1_000_000 + DEFAULT_DICTATED_GRACE_MS);
  });

  it("cancels an unsent pending message on a standalone correction and sends nothing", () => {
    const { step, state, effects } = run([
      arm(T0, "a"),
      arm(T0 + 1_500, "fix", draftOf({ text: "Wrong message." })),
      tick(T0 + 100_000),
    ]);
    assert.deepStrictEqual(dispatched(effects), []);
    assert.strictEqual(state.status, "cancelled");
    assert.deepStrictEqual(state.settled.get("a"), {
      sendId: "a",
      outcome: "cancelled",
      at: T0 + 1_500,
      by: "fix",
    });
    assert.strictEqual(state.settled.get("fix")?.outcome, "absorbed");
    assert.deepStrictEqual(step.outcome, { type: "unchanged", status: "cancelled" });
  });

  it("replaces an unsent pending message with the corrected text, without the phrase", () => {
    const { state, effects } = run([
      arm(T0, "a"),
      arm(T0 + 1_000, "fix", draftOf({ text: "Wrong message. Run lint instead." })),
      tick(T0 + 4_000),
    ]);
    assert.deepStrictEqual(
      effects.filter((effect) => effect.type === "dispatch"),
      [
        {
          type: "dispatch",
          sendId: "fix",
          threadId: THREAD,
          text: "Run lint instead.",
          origin: "typed",
          commitAt: T0 + 4_000,
          supersedes: "a",
        },
      ],
    );
    assert.strictEqual(state.settled.get("a")?.outcome, "cancelled");
  });

  it("sends a correction as written when the corrected message already left", () => {
    const { effects } = run([
      arm(T0, "a"),
      arm(T0 + 3_000, "fix", draftOf({ text: "Wrong message. Run lint instead." })),
      tick(T0 + 6_000),
    ]);
    const sent = effects.flatMap((effect) => (effect.type === "dispatch" ? [effect.text] : []));
    assert.deepStrictEqual(sent, [TEXT, "Wrong message. Run lint instead."]);
  });

  it("refuses a second ordinary send while one is pending", () => {
    const { step, state } = run([arm(T0, "a"), arm(T0 + 1, "b")]);
    assert.deepStrictEqual(step.outcome, {
      type: "refused",
      reason: "send_pending",
      pendingSendId: "a",
    });
    assert.strictEqual(state.pending?.sendId, "a");
  });
});

describe("stepGraceWindow idempotence and time", () => {
  it("never sends a send id twice across retries", () => {
    const { effects, step } = run([
      arm(T0, "a"),
      arm(T0 + 1_000, "a"),
      arm(T0 + 2_999, "a"),
      tick(T0 + 3_000),
      arm(T0 + 3_001, "a"),
      arm(T0 + 9_000, "a", draftOf(), true),
    ]);
    assert.deepStrictEqual(dispatched(effects), ["a"]);
    assert.strictEqual(step.outcome.type === "refused" && step.outcome.reason, "already_committed");
  });

  it("keeps the original countdown when a retry arrives", () => {
    const { step } = run([arm(T0, "a"), arm(T0 + 2_000, "a", draftOf({ text: "other" }))]);
    assert.deepStrictEqual(step.outcome, { type: "unchanged", status: "armed" });
    assert.strictEqual(step.state.pending?.commitAt, T0 + 3_000);
    assert.strictEqual(step.state.pending?.text, TEXT);
  });

  it("never re-arms a cancelled send id", () => {
    const { effects, step } = run([
      arm(T0, "a"),
      control("cancel", T0 + 1, "a"),
      arm(T0 + 2, "a"),
      tick(T0 + 10_000),
    ]);
    assert.deepStrictEqual(dispatched(effects), []);
    assert.strictEqual(step.state.status, "cancelled");
  });

  it("refuses non-finite times without changing anything", () => {
    const armed = run([arm(T0, "a")]).state;
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const event of [tick(now), control("cancel", now, "a"), arm(now, "b")]) {
        const step = stepGraceWindow(armed, event);
        assert.strictEqual(step.state, armed);
        assert.deepStrictEqual(step.effects, []);
        assert.deepStrictEqual(step.outcome, { type: "refused", reason: "invalid_time" });
      }
    }
  });

  it("treats an earlier time as the latest observed one, so nothing commits early", () => {
    const { state, effects } = run([
      arm(T0, "a"),
      tick(T0 + 2_000),
      control("hold", T0 + 100, "a"),
      control("resume", T0 - 50_000, "a"),
    ]);
    assert.strictEqual(state.pending?.remainingMs, 1_000);
    assert.strictEqual(state.pending?.commitAt, T0 + 3_000);
    assert.deepStrictEqual(dispatched(effects), []);
  });

  it("refuses an invalid send id", () => {
    for (const sendId of ["", "   ", "x".repeat(257)]) {
      const { step } = run([arm(T0, sendId)]);
      assert.deepStrictEqual(step.outcome, { type: "refused", reason: "invalid_send_id" });
    }
  });
});
