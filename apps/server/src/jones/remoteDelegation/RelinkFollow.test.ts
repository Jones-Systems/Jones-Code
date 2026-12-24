/**
 * Links last 30 days and are renewed by linking again, which replaces the link's generation.
 * A task delegated through the old link must still end here once its thread there ends.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { layerLinkingEnvironment, linkTo } from "../../peer/PeerLinks.testkit.ts";
import {
  box,
  boxRunId,
  delegateToBox,
  laptop,
  makeBoxThread,
  makeLaptop,
  parentScope,
  parentThreadId,
  seedParent,
  serveBox,
  taskResult,
} from "./RemoteDelegationHarness.testkit.ts";

const setup = Effect.gen(function* () {
  const thread = yield* makeBoxThread;
  const b = yield* serveBox(thread);
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  return { thread, b, offers, server: makeLaptop(database, offers, linking) };
});

const finishThere = (thread: Effect.Success<typeof makeBoxThread>, reply: string) =>
  Ref.set(thread.reply, reply).pipe(
    Effect.andThen(Ref.set(thread.status, "completed")),
    Effect.andThen(Deferred.succeed(thread.finished, undefined)),
  );

it.effect("a running task is followed, read and completed through its renewed link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, offers, server } = yield* setup;
      const a = yield* server;
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const { taskId } = yield* delegateToBox(a);

      // The follower is already waiting there when the link is renewed.
      yield* Deferred.await(thread.waitStarted).pipe(Effect.timeout("5 seconds"));
      yield* linkTo(a.links, b, "full-access");

      const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      expect(yield* a.remote.runStatus(parentScope, task)).toBe("running");
      expect((yield* a.remote.observe(parentScope, task)).observation).toMatchObject({
        environmentId: box.environmentId,
        originalRunId: boxRunId,
      });

      yield* finishThere(thread, "All tests pass.");
      expect(yield* taskResult(a, taskId).pipe(Effect.timeout("8 seconds"))).toMatchObject({
        status: "completed",
        result: "All tests pass.",
      });
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
        Effect.timeout("5 seconds"),
      );
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect("startup completes a task that an earlier renewal stranded", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, server } = yield* setup;
      const taskId = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* server;
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return (yield* delegateToBox(before)).taskId;
        }),
      );
      // Nothing here follows it now: the link is renewed and its thread there ends.
      const after = yield* server;
      yield* linkTo(after.links, b, "full-access");
      yield* finishThere(thread, "All tests pass.");
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId },
      ]);

      yield* after.remote.start();
      expect(yield* taskResult(after, taskId).pipe(Effect.timeout("8 seconds"))).toMatchObject({
        status: "completed",
        result: "All tests pass.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect("a renewed link cannot confirm a restart the old link sent, so the task ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, server } = yield* setup;
      const a = yield* server;
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* finishThere(thread, "All tests pass.");
      yield* taskResult(a, delegated.taskId).pipe(Effect.timeout("8 seconds"));

      yield* Ref.set(thread.sendRestarts, true);
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Start over with the slow suite.",
        clientRequestId: "restarting-follow-up",
      });
      const { taskId } = sent.structuredContent as { taskId: NodeId };
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);

      const ended = yield* taskResult(a, taskId).pipe(Effect.timeout("8 seconds"));
      expect(ended?.status).toBe("failed");
      expect(ended?.result).toContain("was renewed");
      expect(ended?.result).toContain(delegated.remoteChild.threadId);
      // Its Stop stays owed to the link that sent it.
      expect(yield* Ref.get(thread.stops)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);
