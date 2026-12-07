import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { ExternalRequestDeliveryError } from "./ExternalRequestDelivery.ts";
import {
  actor,
  deliveryInput,
  encoded,
  fixture,
  memory,
  owner,
  payload,
  testSlot,
} from "./testFixtures.ts";

const pending = (f: Effect.Success<ReturnType<typeof fixture>>, note: string) =>
  Effect.gen(function* () {
    yield* f.service.receive(deliveryInput(f.link, encoded(payload({ note }))));
    const [first] = yield* f.service.list(owner, {});
    return yield* f.service.get(owner, first!.requestId);
  });

describe("external request review", () => {
  it.effect(
    "requires an interactive owner and a session-bound, single-use arm in the timing window",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const request = yield* pending(f, "delete the branch");
        const decide = { ...request, decision: "approve" as const };
        for (const subject of [
          "mcp-client",
          "voice-local",
          "scheduled:4",
          "mcp-approval:peer",
          "cli-issued-session",
        ]) {
          const rejected = yield* Effect.flip(f.service.decide(actor(subject), decide));
          expect(rejected.code).toBe("resolver_not_permitted");
        }
        expect((yield* Effect.flip(f.service.decide(owner, decide))).code).toBe(
          "confirmation_required",
        );
        const first = yield* f.service.arm(owner, request);
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...decide, armToken: first.armToken })))
            .code,
        ).toBe("confirmation_required");
        yield* TestClock.adjust("400 millis");
        expect(
          (yield* Effect.flip(
            f.service.decide(actor("desktop-bootstrap", "other-session"), {
              ...decide,
              armToken: first.armToken,
            }),
          )).code,
        ).toBe("confirmation_required");
        yield* TestClock.adjust("30 seconds");
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...decide, armToken: first.armToken })))
            .code,
        ).toBe("confirmation_expired");
        const armed = yield* f.service.arm(owner, request);
        yield* TestClock.adjust("400 millis");
        const approved = yield* f.service.decide(owner, { ...decide, armToken: armed.armToken });
        expect(approved).toMatchObject({ status: "approved", dispatchState: "pending" });
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...decide, armToken: armed.armToken })))
            .code,
        ).toBe("stale_revision");
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "binds decisions to the displayed Dispatcher revision, live thread, and owner route",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const initial = yield* pending(f, "The page is blank.");
        yield* Ref.set(f.slot, { ...testSlot, revision: 2 });
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...initial, decision: "approve" }))).code,
        ).toBe("binding_changed");
        const live = yield* f.service.get(owner, initial.requestId);
        yield* Ref.set(f.archived, true);
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...live, decision: "approve" }))).code,
        ).toBe("binding_changed");
        yield* Ref.set(f.archived, false);
        const rerouted = yield* f.service.setRoute(owner, { ...live, route: { kind: "unrouted" } });
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...live, decision: "deny" }))).code,
        ).toBe("stale_revision");
        expect(
          (yield* Effect.flip(f.service.decide(owner, { ...rerouted, decision: "approve" }))).code,
        ).toBe("target_unavailable");
        expect(
          (yield* f.service.decide(owner, { ...rerouted, decision: "deny" })).dispatchState,
        ).toBe("none");
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "recovers an approved dispatch with its original identities and never delivers it again after finalization",
    () =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string | null>>([]);
        const f = yield* fixture({
          deliver: (request) =>
            Effect.gen(function* () {
              const attempts = yield* Ref.updateAndGet(seen, (keys) => [
                ...keys,
                request.dispatchCommandId,
              ]);
              if (attempts.length === 1) return yield* new ExternalRequestDeliveryError();
              return "dispatched" as const;
            }),
        });
        const initial = yield* pending(f, "The page is blank.");
        const approved = yield* f.service.decide(owner, { ...initial, decision: "approve" });
        yield* f.service.sweep;
        expect((yield* f.service.get(owner, initial.requestId)).dispatchState).toBe("pending");
        const recovered = yield* f.reload;
        yield* recovered.sweep;
        yield* recovered.sweep;
        expect((yield* recovered.get(owner, initial.requestId)).dispatchState).toBe("dispatched");
        expect(yield* Ref.get(seen)).toEqual([
          approved.dispatchCommandId,
          approved.dispatchCommandId,
        ]);
      }).pipe(Effect.provide(memory)),
  );
});
