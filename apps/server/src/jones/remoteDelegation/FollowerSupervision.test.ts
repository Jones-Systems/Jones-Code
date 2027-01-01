import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Random from "effect/Random";
import * as TestClock from "effect/testing/TestClock";
import * as FollowerSupervision from "./FollowerSupervision.ts";
import { makeStopContactGate } from "./retrySchedule.ts";
import { CommandId, type NodeId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { linkTo } from "../../peer/PeerLinks.testkit.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  delegateToBox,
  makeBoxThread,
  makeLaptop,
  parentThreadId,
  seedParent,
  serveBox,
} from "./RemoteDelegationHarness.testkit.ts";

it.effect.each(["defect", "typed failure"] as const)(
  "%s retries with jitter even after exponential backoff reaches five minutes",
  (failure) =>
    Effect.gen(function* () {
      let attempts = 0;
      let sample = 0;
      const fiber = yield* FollowerSupervision.retry(
        Effect.suspend(() => {
          attempts++;
          if (attempts === 11) return Effect.succeed("settled");
          return failure === "defect" ? Effect.die("synthetic defect") : Effect.fail("unavailable");
        }),
        { operation: "follow" },
      ).pipe(
        Effect.provideService(Random.Random, {
          nextDoubleUnsafe: () => (sample++ % 2 === 0 ? 0 : 0.5),
          nextIntUnsafe: () => 0,
        }),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      expect(attempts).toBe(1);
      // Alternate 80% and 90% of the capped delay, including at saturation.
      for (const millis of [
        1600, 3600, 6400, 14400, 25600, 57600, 102400, 230400, 240000, 270000,
      ]) {
        const before = attempts;
        yield* TestClock.adjust(millis - 1);
        expect(attempts).toBe(before);
        yield* TestClock.adjust(1);
        expect(attempts).toBe(before + 1);
      }
      expect(yield* Fiber.join(fiber)).toBe("settled");
    }),
);

it.effect.each(["alone", "with defect", "with typed failure"] as const)(
  "an inherited interruption %s retries in the same supervisor",
  (interruption) =>
    Effect.gen(function* () {
      let attempts = 0;
      const fiber = yield* FollowerSupervision.retry(
        Effect.suspend(() => {
          attempts++;
          if (attempts === 2) return Effect.succeed("reconciled");
          return Effect.failCause(
            interruption === "alone"
              ? Cause.interrupt()
              : Cause.combine(
                  Cause.interrupt(),
                  interruption === "with defect" ? Cause.die("defect") : Cause.fail("unavailable"),
                ),
          );
        }),
        { operation: "scan" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(1599);
      expect(attempts).toBe(1);
      yield* TestClock.adjust(1);
      expect(yield* Fiber.await(fiber)).toEqual(Exit.succeed("reconciled"));
      expect(attempts).toBe(2);
    }).pipe(
      Effect.provideService(Random.Random, {
        nextDoubleUnsafe: () => 0,
        nextIntUnsafe: () => 0,
      }),
    ),
);

it.effect("a restarted subscription reconciles again after its child is interrupted", () =>
  Effect.gen(function* () {
    let subscriptions = 0;
    let reconciliations = 0;
    const supervisor = yield* FollowerSupervision.subscribe(
      Effect.suspend(() => (++subscriptions === 1 ? Effect.interrupt : Effect.never)),
      Effect.sync(() => {
        reconciliations++;
      }),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(1600);
    expect(subscriptions).toBe(2);
    expect(reconciliations).toBe(2);
    const exit = yield* Fiber.interrupt(supervisor).pipe(Effect.andThen(Fiber.await(supervisor)));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    yield* TestClock.adjust("10 minutes");
    expect(subscriptions).toBe(2);
  }).pipe(
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => 0,
      nextIntUnsafe: () => 0,
    }),
  ),
);

it.effect("closing the owning scope during backoff never re-arms the operation", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const failed = yield* Deferred.make<void>();
    const owner = yield* Effect.scoped(
      FollowerSupervision.retry(
        Effect.suspend(() => {
          attempts++;
          return Deferred.succeed(failed, undefined).pipe(
            Effect.andThen(Effect.die("synthetic defect")),
          );
        }),
        { operation: "scan" },
      ).pipe(Effect.forkScoped, Effect.andThen(Effect.never)),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(failed);
    yield* Fiber.interrupt(owner);
    yield* TestClock.adjust("10 minutes");
    expect(attempts).toBe(1);
  }),
);

it.effect("owed Stops to one environment back off across tasks and re-activations", () =>
  Effect.gen(function* () {
    const gate = yield* makeStopContactGate;
    const contacts: Array<{ readonly environment: string; readonly at: number }> = [];
    let refusing = true;
    const stop = (environment: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.tap((at) => Effect.sync(() => contacts.push({ environment, at }))),
        Effect.flatMap(() =>
          refusing
            ? Effect.fail("The exact linked task Stop remains owed.")
            : Effect.succeed("confirmed" as const),
        ),
      );
    // Three tasks owe a Stop there. Each attempt is a fresh activation, as when a
    // follower restarts with its own schedule reset, so only the gate spaces them.
    const tasks = yield* Effect.forEach([1, 2, 3], () =>
      gate
        .guard("environment-box", stop("environment-box"), (outcome) => outcome === "confirmed")
        .pipe(
          Effect.result,
          Effect.repeat({ while: (result) => result._tag === "Failure" }),
          Effect.forkChild,
        ),
    );
    for (let second = 0; second < 16 * 60; second++) yield* TestClock.adjust("1 second");
    const box = contacts.filter((contact) => contact.environment === "environment-box");
    const gaps = box.slice(1).map((contact, index) => contact.at - box[index]!.at);
    // Jitter fixed at 80%: two seconds doubling to the five-minute cap, never a flat cadence.
    expect(gaps).toEqual([1600, 3200, 6400, 12800, 25600, 51200, 102400, 204800, 240000, 240000]);

    // Another environment is not held back by this one's refusals.
    yield* gate
      .guard("environment-other", stop("environment-other"), () => false)
      .pipe(Effect.ignore);
    expect(contacts.at(-1)).toEqual({ environment: "environment-other", at: 960_000 });

    // A confirmed Stop clears the backoff, so the other owed Stops follow without waiting for it.
    refusing = false;
    yield* TestClock.adjust("5 minutes");
    yield* Effect.forEach(tasks, Fiber.join, { discard: true });
    const settled = contacts.slice(-3).map((contact) => contact.at);
    expect(new Set(settled).size).toBe(1);
  }).pipe(
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => 0,
      nextIntUnsafe: () => 0,
    }),
  ),
);

it.effect("a new Stop contacts the peer while an older Stop waits for its next check", () =>
  Effect.gen(function* () {
    const gate = yield* makeStopContactGate;
    const contacts: string[] = [];
    const older = gate.guard(
      "linked",
      Effect.suspend(() => {
        contacts.push("older");
        return Effect.fail("unconfirmed");
      }),
      () => false,
    );
    yield* older.pipe(Effect.ignore);
    const retry = yield* older.pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    const fresh = yield* gate
      .guard(
        "linked",
        Effect.sync(() => contacts.push("new")),
        () => false,
        () => true,
      )
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    expect(contacts).toEqual(["older", "new"]);
    yield* Fiber.join(fresh);
    yield* TestClock.adjust(1599);
    expect(contacts).toEqual(["older", "new"]);
    yield* TestClock.adjust(1);
    expect(contacts).toEqual(["older", "new", "older"]);
    expect(Exit.isFailure(yield* Fiber.await(retry))).toBe(true);
  }).pipe(
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => 0,
      nextIntUnsafe: () => 0,
    }),
  ),
);

const refusedStop = (reason?: string) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Stop for this task's original run is still unconfirmed.",
    ...(reason === undefined ? {} : { details: { delegatedTaskStop: { reason } } }),
  });

/** A cancelled task on the box whose Stop there is never confirmed until the test allows it. */
const owedStop = (hooks?: {
  readonly capabilities?: (
    result: OrchestratorMcpCapabilitiesResult,
  ) => OrchestratorMcpCapabilitiesResult;
  readonly beforeScopedStop?: (relink: Effect.Effect<void>) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const failed = yield* Queue.unbounded<void>();
    const calls: Array<{ readonly name: string; readonly at: number }> = [];
    const clock = yield* Clock.Clock;
    const warnings: Array<unknown> = [];
    let relink: Effect.Effect<void> = Effect.void;
    const logger = Logger.make<unknown, void>(({ message }) => {
      if (Array.isArray(message) && message[0] === "remote-delegation.stop-unconfirmed")
        warnings.push(message[1]);
    });
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      undefined,
      undefined,
      undefined,
      (name) => calls.push({ name, at: clock.currentTimeMillisUnsafe() }),
      undefined,
      {
        ...(hooks?.capabilities === undefined ? {} : { capabilities: hooks.capabilities }),
        ...(hooks?.beforeScopedStop === undefined
          ? {}
          : { beforeScopedStop: hooks.beforeScopedStop(Effect.suspend(() => relink)) }),
      },
    ).pipe(
      // Only the Stop's own spacing delays the next attempt.
      Effect.provideService(
        RemoteDelegation.FollowRetrySchedule,
        Schedule.forever.pipe(Schedule.tap(() => Queue.offer(failed, undefined))),
      ),
      Effect.provide(Logger.layer([logger])),
    );
    yield* linkTo(a.links, b, "full-access");
    yield* seedParent(a);
    relink = linkTo(a.links, b, "full-access").pipe(Effect.asVoid, Effect.orDie);
    const task = yield* delegateToBox(a);
    const remoteChild = a.threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [task.taskId] })
      .pipe(Effect.map(({ subagents }) => subagents[0]?.remoteChild));
    const status = a
      .call("task_status", { taskId: task.taskId })
      .pipe(Effect.map((result) => result.structuredContent as Record<string, unknown>));
    return {
      a,
      thread,
      taskId: task.taskId as NodeId,
      failed,
      calls,
      warnings,
      remoteChild,
      status,
    };
  });

const attemptsOf = (calls: ReadonlyArray<{ readonly name: string; readonly at: number }>) =>
  calls.filter(({ name }) => name === "orchestrator_capabilities");

const fixedJitter = Effect.provideService(Random.Random, {
  nextDoubleUnsafe: () => 0,
  nextIntUnsafe: () => 0,
});

it.effect.each([
  { cause: "peer_version_unsupported", peer: "older" },
  { cause: "missing_terminal_settlement", peer: "current" },
] as const)(
  "a Stop held by $cause is reported once and slows to fifteen minutes",
  ({ cause, peer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const owed = yield* owedStop({
          capabilities: (result) => {
            if (peer === "current") return result;
            const { delegatedTaskStopVersion: _version, ...features } = result.features;
            return { ...result, features };
          },
        });
        yield* Ref.set(owed.thread.stopFailure, refusedStop("missing_terminal_settlement"));
        owed.calls.length = 0;
        yield* owed.a.call("task_cancel", { taskId: owed.taskId });
        yield* Queue.take(owed.failed);
        for (let attempt = 1; attempt < 14; attempt++) {
          yield* TestClock.adjust("15 minutes");
          yield* Queue.take(owed.failed);
        }
        expect(attemptsOf(owed.calls)).toHaveLength(14);

        // Five minutes was the old ceiling, so nothing may be sent before twelve (80% of fifteen).
        const refusedAt = yield* Clock.currentTimeMillis;
        yield* TestClock.adjust("6 minutes");
        yield* TestClock.adjust("6 minutes");
        yield* Queue.take(owed.failed);
        expect(attemptsOf(owed.calls).at(-1)!.at - refusedAt).toBe(12 * 60_000);

        expect(owed.warnings).toEqual([
          expect.objectContaining({ taskId: owed.taskId, reason: cause }),
        ]);
        expect((yield* owed.status).unconfirmedStop).toEqual({ reason: cause });
        expect((yield* owed.remoteChild)?.stoppedThere).not.toBe(true);
        expect(yield* Ref.get(owed.thread.stops)).toEqual([]);
      }),
    ).pipe(fixedJitter, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a newer Stop is sent at once while an older one waits out its slow retry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const owed = yield* owedStop();
      yield* Ref.set(owed.thread.stopFailure, refusedStop("missing_terminal_settlement"));
      yield* owed.a.call("task_cancel", { taskId: owed.taskId });
      yield* Queue.take(owed.failed);
      for (let attempt = 1; attempt < 12; attempt++) {
        yield* TestClock.adjust("15 minutes");
        yield* Queue.take(owed.failed);
      }
      const before = yield* Clock.currentTimeMillis;
      yield* Ref.set(owed.thread.stopFailure, null);
      yield* owed.a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:newer-than-stuck"),
      });
      yield* owed.a.call("task_cancel", { taskId: owed.taskId, clientRequestId: "again" });
      yield* confirmed(owed);
      expect(yield* Clock.currentTimeMillis).toBe(before);
    }),
  ).pipe(fixedJitter, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a link replaced while its Stop is being sent parks without reaching the new link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let replaced = 0;
      const owed = yield* owedStop({
        beforeScopedStop: (relink) =>
          relink.pipe(Effect.tap(() => Effect.sync(() => (replaced += 1)))),
      });
      yield* owed.a.call("task_cancel", { taskId: owed.taskId });
      yield* eventually(
        owed.status.pipe(
          Effect.map(
            (status) =>
              (status.unconfirmedStop as { reason?: string } | undefined)?.reason ===
              "link_replaced",
          ),
        ),
      );
      expect(replaced).toBe(1);
      expect(yield* Queue.size(owed.failed)).toBe(0);
      expect(yield* Ref.get(owed.thread.stops)).toEqual([]);
      expect((yield* owed.remoteChild)?.stoppedThere).not.toBe(true);
      expect(yield* owed.a.projections.getOpenRemoteDelegatedTasks).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop whose proof could not be read confirms once the read recovers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const owed = yield* owedStop();
      yield* Ref.set(owed.thread.stopFailure, refusedStop("read_unavailable"));
      yield* owed.a.call("task_cancel", { taskId: owed.taskId });
      yield* Queue.take(owed.failed);
      expect((yield* owed.status).unconfirmedStop).toEqual({ reason: "read_unavailable" });
      yield* Ref.set(owed.thread.stopFailure, null);
      yield* TestClock.adjust("2 seconds");
      yield* confirmed(owed);
      expect(yield* Ref.get(owed.thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* owed.status).not.toHaveProperty("unconfirmedStop");
    }),
  ).pipe(fixedJitter, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { sent: undefined, shown: "unreported" },
  { sent: "a reason from a newer version", shown: "unreported" },
])("a box that answers $sent keeps the ordinary retry and shows $shown", ({ sent, shown }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const owed = yield* owedStop();
      yield* Ref.set(owed.thread.stopFailure, refusedStop(sent));
      yield* owed.a.call("task_cancel", { taskId: owed.taskId });
      yield* Queue.take(owed.failed);
      for (let attempt = 1; attempt < 12; attempt++) {
        yield* TestClock.adjust("5 minutes");
        yield* Queue.take(owed.failed);
      }
      expect(owed.warnings).toEqual([
        expect.objectContaining({ taskId: owed.taskId, reason: shown }),
      ]);
      expect((yield* owed.status).unconfirmedStop).toEqual({ reason: shown });
    }),
  ).pipe(fixedJitter, Effect.provide(NodeHttpServer.layerTest)),
);

/** Polls a condition driven by real HTTP work, which the test clock does not pace. */
const eventually = <E, R>(condition: Effect.Effect<boolean, E, R>) =>
  condition.pipe(
    Effect.tap((done) => (done ? Effect.void : TestClock.withLive(Effect.sleep("20 millis")))),
    Effect.repeat({ until: (done) => done }),
  );

const confirmed = (owed: Effect.Success<ReturnType<typeof owedStop>>) =>
  eventually(owed.remoteChild.pipe(Effect.map((remote) => remote?.stoppedThere === true)));
