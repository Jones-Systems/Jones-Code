import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { awaitDispatched } from "./receiver.testkit.ts";
import { p1Owner, p1Scope, p1Services, receiverP1LayerWith } from "./receiverP1.testkit.ts";

const target = () => Effect.succeed({ destination: "destination" });

it.effect.each([
  { verdict: "risky", grantUnavailableReason: "risky_request" },
  { verdict: "malicious", grantUnavailableReason: "malicious_request" },
  { verdict: "failed", grantUnavailableReason: "screening_incomplete" },
] as const)(
  "review offers a $verdict request for this request only and refuses a duration clearly",
  ({ verdict, grantUnavailableReason }) =>
    Effect.gen(function* () {
      const { intake, review, sql } = yield* p1Services;
      let sends = 0;
      intake.register("t3_thread_send", () => Effect.sync(() => ({ sends: ++sends })), target);
      yield* intake
        .invoke(
          "t3_thread_send",
          { clientRequestId: "send", threadId: "destination", message: "Synthetic message" },
          p1Scope,
        )
        .pipe(Effect.asVoid, Effect.flip);
      const held = (yield* intake.snapshot()).pending[0]!;
      expect((yield* review.item(held.id, p1Owner)).extension).toMatchObject({
        grantable: false,
        grantUnavailableReason,
      });
      const decision = {
        id: held.id,
        bindingDigest: held.bindingDigest,
        decision: "approve",
      } as const;
      // An older client can still send a duration.
      expect(
        yield* review
          .decide({ ...decision, grant: { durationSeconds: 86400 } }, p1Owner)
          .pipe(Effect.flip),
      ).toMatchObject({
        code: "conflict",
        reason: "grant_ineligible",
        message: expect.stringContaining("Approve this request only"),
        current: { admission: { id: held.id, status: "held" }, grant: null },
      });
      expect(yield* sql`SELECT * FROM jones_remote_admission_grants`).toEqual([]);
      expect(sends).toBe(0);
      expect((yield* review.decide(decision, p1Owner)).grant).toBeNull();
      yield* awaitDispatched(held.id);
      expect(sends).toBe(1);
    }).pipe(
      Effect.provide(
        receiverP1LayerWith(() =>
          verdict === "failed"
            ? Effect.fail("synthetic evaluator failure")
            : Effect.succeed({ verdict: "hold", category: verdict, reason: "Synthetic finding" }),
        ),
      ),
    ),
);
