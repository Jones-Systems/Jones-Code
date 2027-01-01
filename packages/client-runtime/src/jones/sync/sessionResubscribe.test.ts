import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DestructiveGuardHoldId } from "@t3tools/contracts/jones/destructiveGuardHold";
import type {
  AttentionInboxItem,
  AttentionInboxEvent,
} from "@t3tools/contracts/jones/attentionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as RpcClientError from "effect/rpc/RpcClientError";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import { scopeRequiredError, subscribe } from "../../rpc/client.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import type * as RpcSession from "../../rpc/session.ts";
import { failedSessionStreamEnd, keepSubscribed } from "./sessionResubscribe.ts";
import { subscribeAttentionInbox } from "../attentionNotifications/attentionInbox.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const transportLost = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "stream reset",
      cause: new Error("stream reset"),
    }),
  });

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("TestSessionResubscribe.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return { activeSession, retryCount, supervisor };
});

const settle = Effect.fn("TestSessionResubscribe.settle")(function* () {
  for (let attempt = 0; attempt < 100; attempt += 1) yield* Effect.yieldNow;
});

/** Serves terminal events from `serve`, numbering each subscription from 1. */
const terminalClient = (serve: (subscription: number) => Stream.Stream<unknown, unknown>) => {
  const counter = { subscriptions: 0 };
  const client = {
    [WS_METHODS.subscribeTerminalMetadata]: () => {
      counter.subscriptions += 1;
      return serve(counter.subscriptions);
    },
  } as unknown as WsRpcProtocolClient;
  return { client, counter };
};

describe("failedSessionStreamEnd", () => {
  it("classifies the endings that may resubscribe and leaves domain failures alone", () => {
    expect(failedSessionStreamEnd(Cause.fail(transportLost()), true)).toBe("transport-lost");
    expect(failedSessionStreamEnd(Cause.interrupt(), false)).toBe("interrupted");
    expect(failedSessionStreamEnd(Cause.die(new Error("boom")), false)).toBe("defect");
    expect(failedSessionStreamEnd(Cause.fail("domain failure"), false)).toBeUndefined();
  });
});

describe("same-session resubscribe", () => {
  it.effect.each(["complete", "interrupt"] as const)(
    "invalidates a stopped inbox and discovers a new hold on the same session after %s",
    (end) =>
      Effect.gen(function* () {
        const { activeSession, retryCount, supervisor } = yield* makeHarness();
        const environmentId = TARGET.environmentId;
        const threadId = ThreadId.make("guard-thread");
        const createdAt = "2026-12-06T12:00:00.000Z";
        let attempts = 0;
        const items: AttentionInboxItem[] = [];
        const client = {
          "attentionInbox.subscribe": () => {
            attempts++;
            const opening: AttentionInboxEvent = {
              type: "snapshot",
              snapshot: {
                environmentId,
                generatedAt: createdAt,
                revision: attempts,
                items: [...items],
              },
            };
            return Stream.concat(
              Stream.succeed(opening),
              attempts > 1
                ? Stream.never
                : end === "complete"
                  ? Stream.empty
                  : Stream.failCause(Cause.interrupt()),
            );
          },
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
        const seen: Array<ReadonlyArray<string> | null> = [];
        const fiber = yield* subscribeAttentionInbox({ accepts: ["start_failure"] }).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              seen.push(state?.items.map((item) => item.itemId) ?? null);
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* settle();
        expect(seen).toEqual([[], null]);
        const holdId = DestructiveGuardHoldId.make("hold-after-outage");
        items.push({
          kind: "guard_hold",
          itemId: holdId,
          environmentId,
          threadId,
          projectId: ProjectId.make("project"),
          threadTitle: "Pending",
          createdAt,
          hold: {
            holdId,
            environmentId,
            threadId,
            createdAt,
            revision: 1,
            status: "pending",
            expiresAt: "2026-12-06T13:00:00.000Z",
            origin: { channel: "interactive_ui", originLabel: "Test", isVoice: false },
            items: [
              {
                itemId: "workspace",
                effectDigest: "a".repeat(64),
                title: "Remove workspace",
                shortExplanation: "No backup",
                reversibility: "irreversible",
              },
            ],
          },
        });
        yield* TestClock.adjust("999 millis");
        expect(attempts).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* settle();
        expect(seen).toEqual([[], null, [holdId]]);
        expect(attempts).toBe(2);
        expect(yield* Ref.get(retryCount)).toBe(0);
        yield* Fiber.interrupt(fiber);
      }),
  );

  it.effect("keeps a completed subscription dormant without the option", () =>
    Effect.gen(function* () {
      const { client, counter } = terminalClient(() => Stream.empty);
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* settle();
      yield* TestClock.adjust("1 minute");
      yield* settle();
      yield* Fiber.interrupt(subscriptionFiber);

      expect(counter.subscriptions).toBe(1);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect.each(["completed", "transport-lost", "interrupted", "defect"] as const)(
    "resubscribes on the same live session after the stream is %s, with backoff",
    (ending) =>
      Effect.gen(function* () {
        // Regression: the sidebar stream ended while its connection stayed up and
        // never resumed, so new threads stayed blank until the window was reloaded.
        const { client, counter } = terminalClient((subscription) => {
          if (subscription > 2) return Stream.never;
          switch (ending) {
            case "completed":
              return Stream.empty;
            case "transport-lost":
              return Stream.fail(transportLost());
            case "interrupted":
              return Stream.failCause(Cause.interrupt());
            case "defect":
              return Stream.die(new Error("boom"));
          }
        });
        const { activeSession, retryCount, supervisor } = yield* makeHarness();
        let defects = 0;

        yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
        const subscriptionFiber = yield* subscribe(
          WS_METHODS.subscribeTerminalMetadata,
          {},
          {
            onDefect: () =>
              Effect.sync(() => {
                defects += 1;
              }),
            resubscribeWhileSessionCurrent: "1 second",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* settle();
        expect(counter.subscriptions).toBe(1);
        yield* TestClock.adjust("999 millis");
        yield* settle();
        expect(counter.subscriptions).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* settle();
        expect(counter.subscriptions).toBe(2);
        // The second consecutive ending doubles the delay.
        yield* TestClock.adjust("1 second");
        yield* settle();
        expect(counter.subscriptions).toBe(2);
        yield* TestClock.adjust("1 second");
        yield* settle();
        expect(counter.subscriptions).toBe(3);
        yield* TestClock.adjust("1 minute");
        yield* settle();
        yield* Fiber.interrupt(subscriptionFiber);

        expect(counter.subscriptions).toBe(3);
        expect(yield* Ref.get(retryCount)).toBe(0);
        // Both RpcClientDefect transport failures and dies report through onDefect.
        expect(defects).toBe(ending === "defect" || ending === "transport-lost" ? 2 : 0);
      }),
  );

  it.effect("keeps backing off when each stream emits a value and then ends", () =>
    Effect.gen(function* () {
      const { client, counter } = terminalClient((subscription) =>
        subscription > 2 ? Stream.never : Stream.make({ type: "output" }),
      );
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        { resubscribeWhileSessionCurrent: "1 second" },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* settle();
      yield* TestClock.adjust("1 second");
      yield* settle();
      expect(counter.subscriptions).toBe(2);
      // A first value alone does not prove the stream healthy.
      yield* TestClock.adjust("1 second");
      yield* settle();
      expect(counter.subscriptions).toBe(2);
      yield* TestClock.adjust("1 second");
      yield* settle();
      expect(counter.subscriptions).toBe(3);
      yield* Fiber.interrupt(subscriptionFiber);
    }),
  );

  it.effect("restarts the backoff after a stream stays open for 30 seconds", () =>
    Effect.gen(function* () {
      const { client, counter } = terminalClient((subscription) => {
        if (subscription === 1) return Stream.empty;
        if (subscription === 2) return Stream.fromEffect(Effect.sleep("40 seconds"));
        return Stream.never;
      });
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        { resubscribeWhileSessionCurrent: "1 second" },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* settle();
      yield* TestClock.adjust("1 second");
      yield* settle();
      expect(counter.subscriptions).toBe(2);
      yield* TestClock.adjust("40 seconds");
      yield* settle();
      expect(counter.subscriptions).toBe(2);
      // Without the reset this would wait 2 seconds.
      yield* TestClock.adjust("1 second");
      yield* settle();
      expect(counter.subscriptions).toBe(3);
      yield* Fiber.interrupt(subscriptionFiber);
    }),
  );

  it.effect("leaves a replaced session to the new subscription instead of resubscribing", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          return Stream.empty;
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        { resubscribeWhileSessionCurrent: "1 second" },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* settle();
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* settle();
      yield* TestClock.adjust("1 minute");
      yield* settle();
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
    }),
  );
});

describe("keepSubscribed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const track = () => {
    const attempts: Array<{ end: (error?: unknown) => void; closed: boolean }> = [];
    const stop = keepSubscribed((end) => {
      const attempt = { end, closed: false };
      attempts.push(attempt);
      return () => {
        attempt.closed = true;
      };
    });
    return { attempts, stop };
  };

  it("opens an ended attempt again, more slowly each time until one stays healthy", () => {
    const { attempts, stop } = track();
    const endAndExpectNextAfter = (seconds: number) => {
      const count = attempts.length;
      attempts.at(-1)!.end(new Error("failed"));
      attempts.at(-1)!.end();
      vi.advanceTimersByTime(seconds * 1_000 - 1);
      expect(attempts).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(attempts.map((attempt) => attempt.closed)).toEqual([
        ...Array.from({ length: count }, () => true),
        false,
      ]);
    };
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) endAndExpectNextAfter(seconds);
    vi.advanceTimersByTime(30_000);
    endAndExpectNextAfter(1);
    stop();
    expect(attempts.every((attempt) => attempt.closed)).toBe(true);
  });

  it("opens an attempt that could not start again", () => {
    let calls = 0;
    const stop = keepSubscribed(() => {
      calls += 1;
      throw new Error("no session");
    });
    vi.advanceTimersByTime(3_000);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(calls).toBe(3);
  });

  it("does not ask again after a refused permission or once it was stopped", () => {
    const refused = track();
    refused.attempts[0]!.end(scopeRequiredError(AuthOrchestrationReadScope));
    const waiting = track();
    waiting.attempts[0]!.end();
    waiting.stop();
    const late = track();
    late.stop();
    late.attempts[0]!.end();
    vi.advanceTimersByTime(10 * 60_000);
    expect([refused, waiting, late].map(({ attempts }) => attempts.length)).toEqual([1, 1, 1]);
  });
});
