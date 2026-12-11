import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import type { GraceOutcome } from "./sendGraceWindow.ts";
import {
  makeGraceWindowRunner,
  type GraceDispatch,
  type GraceRestoreDraft,
  type GraceWindowRunnerOptions,
} from "./sendGraceWindowRunner.ts";
import { DRAFT_VARIANTS, draftOf } from "./sendSafety.testkit.ts";

const SEED = 0x5e_4d22;

const setup = (config?: GraceWindowRunnerOptions["config"]) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<ReadonlyArray<GraceDispatch & { readonly at: number }>>([]);
    const restored = yield* Ref.make<ReadonlyArray<GraceRestoreDraft>>([]);
    const runner = yield* makeGraceWindowRunner({
      ...(config === undefined ? {} : { config }),
      dispatch: (send) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          Ref.update(sent, (all) => [...all, { ...send, at }]),
        ),
      restoreDraft: (draft) => Ref.update(restored, (all) => [...all, draft]),
    });
    const sentIds = Ref.get(sent).pipe(Effect.map((all) => all.map(({ sendId }) => sendId)));
    return { runner, sent, sentIds, restored };
  });

const reasonOf = (outcome: GraceOutcome) => (outcome.type === "refused" ? outcome.reason : null);

describe("makeGraceWindowRunner on the TestClock", () => {
  it.effect("sends a typed message exactly 3 s after Send, once", () =>
    Effect.gen(function* () {
      const { runner, sent, sentIds } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* TestClock.adjust(2_999);
      assert.deepStrictEqual(yield* sentIds, []);
      assert.strictEqual((yield* runner.state).status, "armed");
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
      assert.strictEqual((yield* Ref.get(sent))[0]?.at, 3_000);
      yield* TestClock.adjust(60_000);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("waits the configured dictated window", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup({ dictatedGraceMs: 6_000 });
      const draft = draftOf({ origin: "dictated", msSinceLastDictationFinal: 1_000 });
      yield* runner.arm({ sendId: "a", draft });
      yield* TestClock.adjust(5_999);
      assert.deepStrictEqual(yield* sentIds, []);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends at once only on explicit bypass", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup();
      const outcome = yield* runner.arm({ sendId: "a", draft: draftOf(), bypassGrace: true });
      assert.deepStrictEqual(outcome, { type: "accepted", from: "idle", to: "committed" });
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("Cancel at commitAt - 1 sends nothing, ever", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* TestClock.adjust(2_999);
      const outcome = yield* runner.cancel("a");
      assert.deepStrictEqual(outcome, { type: "accepted", from: "armed", to: "cancelled" });
      yield* TestClock.adjust(3_600_000);
      assert.deepStrictEqual(yield* sentIds, []);
    }).pipe(Effect.scoped),
  );

  it.effect("Edit at commitAt - 1 returns the draft and sends nothing", () =>
    Effect.gen(function* () {
      const { runner, sentIds, restored } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf({ text: "Delete the branch" }) });
      yield* TestClock.adjust(2_999);
      yield* runner.edit("a");
      yield* TestClock.adjust(10_000);
      assert.deepStrictEqual(yield* sentIds, []);
      assert.deepStrictEqual(yield* Ref.get(restored), [
        { type: "restore_draft", sendId: "a", text: "Delete the branch" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("a Cancel after the commit is refused as already committed", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* TestClock.adjust(3_000);
      assert.strictEqual(reasonOf(yield* runner.cancel("a")), "already_committed");
      assert.strictEqual(reasonOf(yield* runner.edit("a")), "already_committed");
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("Hold never commits; Resume restarts the countdown it had left", () =>
    Effect.gen(function* () {
      const { runner, sent, sentIds } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* TestClock.adjust(1_000);
      yield* runner.hold("a");
      yield* TestClock.adjust(24 * 60 * 60 * 1_000);
      assert.deepStrictEqual(yield* sentIds, []);
      yield* runner.resume("a");
      yield* TestClock.adjust(1_999);
      assert.deepStrictEqual(yield* sentIds, []);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
      assert.strictEqual((yield* Ref.get(sent))[0]?.at, 1_000 + 24 * 60 * 60 * 1_000 + 2_000);
    }).pipe(Effect.scoped),
  );

  it.effect("a Hold/Resume cycle leaves the stale wake harmless", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup();
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* TestClock.adjust(500);
      yield* runner.hold("a");
      yield* TestClock.adjust(500);
      yield* runner.resume("a");
      // The first wake fires at 3 000; the countdown now ends at 3 500.
      yield* TestClock.adjust(2_000);
      assert.deepStrictEqual(yield* sentIds, []);
      yield* TestClock.adjust(499);
      assert.deepStrictEqual(yield* sentIds, []);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a Cancel racing the countdown's last millisecond either cancels or is refused", () =>
    Effect.gen(function* () {
      for (const order of ["cancel-first", "clock-first"] as const) {
        const scope = yield* Scope.make();
        const { runner, sentIds } = yield* setup().pipe(Scope.provide(scope));
        yield* runner.arm({ sendId: "a", draft: draftOf() });
        yield* TestClock.adjust(2_999);
        const [outcome] = yield* Effect.all(
          order === "cancel-first"
            ? [runner.cancel("a"), TestClock.adjust(1)]
            : [Effect.andThen(TestClock.adjust(1), runner.cancel("a")), Effect.void],
          { concurrency: "unbounded" },
        );
        const ids = yield* sentIds;
        if (outcome.type === "accepted") assert.deepStrictEqual(ids, []);
        else {
          assert.strictEqual(reasonOf(outcome), "already_committed");
          assert.deepStrictEqual(ids, ["a"]);
        }
        yield* TestClock.adjust(10_000);
        assert.deepStrictEqual(yield* sentIds, ids);
        yield* Scope.close(scope, Exit.void);
      }
    }),
  );

  it.effect("concurrent retries of one send id send it once", () =>
    Effect.gen(function* () {
      const { runner, sentIds } = yield* setup();
      const outcomes = yield* Effect.all(
        Array.from({ length: 8 }, () => runner.arm({ sendId: "a", draft: draftOf() })),
        { concurrency: "unbounded" },
      );
      assert.strictEqual(outcomes.filter((outcome) => outcome.type === "accepted").length, 1);
      yield* TestClock.adjust(3_000);
      yield* Effect.all(
        Array.from({ length: 8 }, () => runner.arm({ sendId: "a", draft: draftOf() })),
        { concurrency: "unbounded" },
      );
      yield* TestClock.adjust(10_000);
      assert.deepStrictEqual(yield* sentIds, ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops its timers when its scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { runner, sentIds } = yield* setup().pipe(Scope.provide(scope));
      yield* runner.arm({ sendId: "a", draft: draftOf() });
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(10_000);
      assert.deepStrictEqual(yield* sentIds, []);
    }),
  );

  const int = (minimum: number, maximum: number) =>
    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
  const op = Arbitrary.all([
    int(0, 6),
    int(0, 2),
    int(0, DRAFT_VARIANTS.length - 1),
    int(0, 4_000),
  ]);

  it.effect.prop(
    "random sequences on the clock send each id at most once, and only when committed",
    [Arbitrary.array(op, { maxLength: 24 })],
    ([ops]) =>
      Effect.gen(function* () {
        const { runner, sent } = yield* setup();
        for (const [kind, id, variant, wait] of ops) {
          const sendId = ["a", "b", "c"][id]!;
          const { draft, bypass } = DRAFT_VARIANTS[variant]!;
          if (kind <= 1) {
            yield* runner.arm(bypass ? { sendId, draft, bypassGrace: true } : { sendId, draft });
          } else if (kind === 2) yield* runner.cancel(sendId);
          else if (kind === 3) yield* runner.edit(sendId);
          else if (kind === 4) yield* runner.hold(sendId);
          else if (kind === 5) yield* runner.resume(sendId);
          yield* TestClock.adjust(wait);
        }
        yield* TestClock.adjust(120_000);
        const dispatches = yield* Ref.get(sent);
        const ids = dispatches.map(({ sendId }) => sendId);
        assert.strictEqual(new Set(ids).size, ids.length);
        const state = yield* runner.state;
        for (const send of dispatches) {
          const record = state.settled.get(send.sendId);
          assert.strictEqual(record?.outcome, "committed");
          // Dispatch happens when the countdown ends, never before.
          assert.isTrue(send.at >= send.commitAt);
          assert.strictEqual(record?.at, send.commitAt);
        }
        for (const [sendId, record] of state.settled) {
          assert.strictEqual(record.outcome === "committed", ids.includes(sendId));
        }
        if (state.status === "armed") assert.fail("a countdown outlived two minutes of clock");
      }).pipe(Effect.scoped),
    { arbitrary: { seed: SEED, runs: 150 }, timeout: 30_000 },
  );
});
