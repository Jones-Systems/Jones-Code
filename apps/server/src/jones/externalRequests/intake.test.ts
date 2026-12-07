import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  EXTERNAL_REQUEST_MAX_BODY_BYTES,
  EXTERNAL_REQUEST_PENDING_LIMIT,
  EXTERNAL_REQUEST_RATE_LIMIT,
} from "./intake.ts";
import { deliveryInput, encoded, fixture, memory, owner, payload } from "./testFixtures.ts";

describe("external request intake", () => {
  it.effect(
    "requires the link token and signature over raw bytes before accepting a strict payload",
    () =>
      Effect.gen(function* () {
        const { service, link } = yield* fixture();
        const valid = deliveryInput(link);
        expect((yield* service.receive({ ...valid, hookId: "jxr-0000000000000000" })).kind).toBe(
          "not_found",
        );
        expect((yield* service.receive({ ...valid, token: "0".repeat(64) })).kind).toBe(
          "not_found",
        );
        expect((yield* service.receive({ ...valid, headers: {} })).kind).toBe("invalid_signature");
        expect(
          (yield* service.receive({
            ...valid,
            readBody: Effect.succeed(encoded(payload({ note: "Changed" }))),
          })).kind,
        ).toBe("invalid_signature");
        expect(
          (yield* service.receive(
            deliveryInput(link, new Uint8Array(EXTERNAL_REQUEST_MAX_BODY_BYTES + 1)),
          )).kind,
        ).toBe("body_too_large");
        expect(
          (yield* service.receive(
            deliveryInput(link, encoded({ ...payload(), threadId: "intruder" })),
          )).kind,
        ).toBe("invalid_request");
        expect(
          (yield* service.receive(
            deliveryInput(link, encoded(payload({ origin: "https://other.example.test" }))),
          )).kind,
        ).toBe("forbidden_origin");
        expect(yield* service.list(owner, {})).toEqual([]);
        expect((yield* service.receive(valid)).kind).toBe("accepted");
        expect((yield* service.list(owner, {}))[0]?.linkLabel).toBe("Feedback");
        yield* service.revokeLink(owner, link.linkId);
        expect((yield* service.receive(valid)).kind).toBe("not_found");
        const [listed] = yield* service.listLinks(owner);
        expect(listed).toMatchObject({ enabled: false });
        expect(listed).not.toHaveProperty("signingSecret");
        expect(listed).not.toHaveProperty("webhookUrl");
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "deduplicates concurrent retries with different receive times and preserves the original receipt",
    () =>
      Effect.gen(function* () {
        const { service, link } = yield* fixture();
        const [accepted, retry] = yield* Effect.all(
          [
            service.receive(
              deliveryInput(link, encoded(payload()), {
                relayDeliveryId: Effect.succeedSome("relay-original"),
              }),
            ),
            service.receive(
              deliveryInput(link, encoded(payload({ receivedAt: "2026-12-07T12:01:00.000Z" })), {
                relayDeliveryId: Effect.succeedSome("relay-retry"),
              }),
            ),
          ],
          { concurrency: 2 },
        );
        expect(accepted.kind).toBe("accepted");
        expect(retry.kind).toBe("accepted");
        expect(
          [accepted, retry].filter((entry) => entry.kind === "accepted" && entry.duplicate),
        ).toHaveLength(1);
        if (accepted.kind === "accepted" && retry.kind === "accepted")
          expect(accepted.deliveryId).toBe(retry.deliveryId);
        expect(
          (yield* service.receive(deliveryInput(link, encoded(payload({ note: "Changed" }))))).kind,
        ).toBe("content_conflict");
        expect(yield* service.list(owner, {})).toHaveLength(1);
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "limits new requests per link and bounds its pending backlog without throttling retries",
    () =>
      Effect.gen(function* () {
        const { service, link } = yield* fixture();
        const send = (i: number) =>
          service.receive(deliveryInput(link, encoded(payload({ submissionId: `sub-${i}` }))));
        for (let i = 0; i < EXTERNAL_REQUEST_PENDING_LIMIT; i++) {
          if (i > 0 && i % EXTERNAL_REQUEST_RATE_LIMIT === 0) yield* TestClock.adjust("61 seconds");
          expect((yield* send(i)).kind).toBe("accepted");
          if (i === EXTERNAL_REQUEST_RATE_LIMIT - 1)
            expect((yield* send(i + 1)).kind).toBe("rate_limited");
        }
        yield* TestClock.adjust("61 seconds");
        expect((yield* send(EXTERNAL_REQUEST_PENDING_LIMIT)).kind).toBe("pending_limit");
        expect(yield* send(0)).toMatchObject({ kind: "accepted", duplicate: true });
      }).pipe(Effect.provide(memory)),
  );
});
