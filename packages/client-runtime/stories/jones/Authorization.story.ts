import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import type { ConnectionAttemptError } from "../../src/connection/model.ts";
import { doStep, expectStep } from "../../testkit/story/Actors.ts";
import { createStoryStore, type HostRef, type StoryStep } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const { Auth } = Story;

const TICKET_PATH = "/api/auth/websocket-ticket/rpc";

const relayBox = (id: string): HostRef =>
  Story.Host.define(id, {
    label: "Jones Relay Box",
    httpBaseUrl: "https://jones-relay.example.test",
    dpopEnabled: true,
  });

const connectRelay = (box: HostRef): ReadonlyArray<StoryStep> => [
  Story.Relay.linkHost(box, { httpBaseUrl: "https://jones-relay.example.test" }),
  Story.Client.registerRelay(box),
  Story.Client.awaitConnected(box, { minGeneration: 1 }),
];

const attempts = createStoryStore(
  () => new Map<string, Fiber.Fiber<Exit.Exit<unknown, ConnectionAttemptError>>>(),
);

const silenceTicket = (box: HostRef, silent: boolean): StoryStep =>
  doStep(
    `${silent ? "silence" : "restore"} the websocket ticket on ${box.environmentId}`,
    (state) => state.host(box).setHttpHandler(TICKET_PATH, silent ? () => Effect.never : undefined),
  );

const startRelayAuthorize = (box: HostRef, as: string): StoryStep =>
  doStep(`start relay authorize '${as}' on ${box.environmentId}`, (state) =>
    Effect.gen(function* () {
      const fiber = yield* state
        .auth()
        .authorizeDpop({ expectedEnvironmentId: box.environmentId })
        .pipe(Effect.exit, Effect.forkScoped);
      attempts.get(state).set(as, fiber);
      yield* Effect.yieldNow;
    }),
  );

const expectRelayAuthorizeFailed = (as: string, expected: Record<string, unknown>): StoryStep =>
  expectStep(`relay authorize '${as}' failed`, (state) =>
    Effect.gen(function* () {
      const fiber = attempts.get(state).get(as);
      if (fiber === undefined) throw new Error(`Unknown relay authorize '${as}'`);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) return;
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      if (reason?._tag === "Fail") expect(reason.error).toMatchObject(expected);
    }),
  );

describe("Spec: Jones relay ticket failures keep or evict the relay token deliberately", () => {
  it.effect.each([
    { failure: { reason: "missing_credential" }, cause: "missing_credential" },
    { failure: { dpopFailureReason: "key_mismatch" }, cause: "dpop_proof_rejected" },
    { failure: { credentialFailureReason: "session_revoked" }, cause: "session_revoked" },
  ] as const)(
    "propagates relay ticket $cause without renewing through relay",
    ({ failure, cause }) => {
      const box = relayBox(`env-jones-relay-${cause}`);
      return Story.make({
        name: `jones-relay-ticket-${cause}`,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        ...connectRelay(box),
        Auth.saveRelayToken(box, "cached"),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, traceId: "trace-ticket", once: true, ...failure },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: cause,
            traceId: "trace-ticket",
          },
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0, wsTicketFetchesDelta: 1 }),
      );
    },
  );

  it.effect.each([{ cached: true }, { cached: false }])(
    "keeps the relay token for the next attempt after a ticket timeout (cached=$cached)",
    ({ cached }) => {
      const box = relayBox(`env-jones-relay-timeout-${cached}`);
      return Story.make({
        name: `jones-relay-ticket-timeout-${cached}`,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        ...connectRelay(box),
        !cached && Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        silenceTicket(box, true),
        startRelayAuthorize(box, "silent"),
        Story.settle(12),
        Story.advance("10 seconds"),
        expectRelayAuthorizeFailed("silent", {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          via: "relay",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: cached ? 0 : 1, wsTicketFetchesDelta: 1 }),
        Auth.saveRelayToken(box, "kept"),
        silenceTicket(box, false),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectDpopCache(box, { relaySameAs: "kept" }),
        Auth.expectCounts(box, { relayConnectsDelta: cached ? 0 : 1, wsTicketFetchesDelta: 2 }),
      );
    },
  );

  it.effect("evicts a rejected replacement relay token without a second renewal", () => {
    const box = relayBox("env-jones-relay-replacement-rejected");
    return Story.make({
      name: "jones-relay-replacement-rejected",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      ...connectRelay(box),
      Auth.rememberCounts(box),
      Auth.setHostFault(box, { wsTicket: { status: 401 } }),
      Auth.authorize(box, {
        mode: "dpop",
        expectFailure: { tag: "ConnectionBlockedError", reason: "authentication" },
      }),
      Auth.expectDpopCache(box, { relayAbsent: true }),
      Auth.expectCounts(box, { relayConnectsDelta: 1, wsTicketFetchesDelta: 2 }),
      Auth.setHostFault(box, { wsTicket: null }),
    );
  });

  it.effect("refreshes a mismatched relay endpoint once and still requires the right host", () => {
    const box = relayBox("env-jones-relay-wrong-host");
    return Story.make({
      name: "jones-relay-wrong-host",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      ...connectRelay(box),
      Auth.setIdentity(box, "another-environment"),
      Auth.rememberCounts(box),
      Auth.authorize(box, {
        mode: "dpop",
        expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
      }),
      Auth.expectCounts(box, {
        relayConnectsDelta: 1,
        descriptorFetchesDelta: 2,
        tokenExchangesDelta: 0,
      }),
      Auth.setIdentity(box, null),
    );
  });
});
