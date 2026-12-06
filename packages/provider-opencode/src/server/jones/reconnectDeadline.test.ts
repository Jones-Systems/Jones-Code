import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OpenCodeClient } from "@opencode/client/effect";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as OpenCode2Adapter from "../v2/adapter.ts";
import { OpenCode2Server, type OpenCode2Connection } from "../v2/OpenCode2Server.ts";

const cwd = "/work/opencode";
const threadId = ThreadId.make("opencode-reconnect-deadline");
const providerSessionId = ProviderSessionId.make("opencode-reconnect-session");
const instanceId = ProviderInstanceId.make("opencode");
const modelSelection = { instanceId, model: "opencode/big-pickle" };
const runtimePolicy = { runtimeMode: "full-access", interactionMode: "default", cwd } as const;
const sessionInput = { threadId, providerSessionId, modelSelection, runtimePolicy };
const turnInput = {
  ...sessionInput,
  appThread: {
    title: "Recovery test",
    lineage: { parentThreadId: null },
  } as OrchestrationV2AppThread,
  runId: RunId.make("opencode-reconnect-run"),
  attemptId: RunAttemptId.make("opencode-reconnect-attempt"),
  rootNodeId: NodeId.make("opencode-reconnect-node"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  message: {
    messageId: MessageId.make("opencode-reconnect-message"),
    text: "hello",
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
    scheduledTaskId: undefined,
    senderThreadId: undefined,
  },
};

describe("OpenCode owned reconnect deadline", () => {
  it.effect.each(["session.active", "message.list"] as const)(
    "settles the prior turn when %s stays silent and the process stays alive",
    (stallAt) =>
      Effect.gen(function* () {
        const disconnect = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const abandoned = yield* Deferred.make<void>();
        let subscriptions = 0;
        let leases = 0;
        let sessions = 0;
        let prompts = 0;
        const stall = Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)),
        );
        const client = {
          model: {
            list: () =>
              Effect.succeed({
                data: [
                  {
                    id: "big-pickle",
                    providerID: "opencode",
                    limit: { context: 200_000 },
                    variants: [],
                  },
                ],
              }),
          },
          session: {
            create: () =>
              Effect.sync(() => ({
                id: `session-${++sessions}`,
                agent: "build",
                model: { id: "big-pickle", providerID: "opencode" },
              })),
            active: () => (stallAt === "session.active" ? stall : Effect.succeed({})),
            instructions: { entry: { put: () => Effect.void } },
            prompt: () =>
              Effect.sync(() => {
                prompts += 1;
              }),
          },
          message: { list: () => stall },
        } as unknown as OpenCodeClient;
        const connection: OpenCode2Connection = {
          client,
          url: "http://127.0.0.1",
          version: "2.0.28",
          external: false,
          processExit: Effect.never,
          events: Effect.sync(() =>
            ++subscriptions === 1
              ? Stream.fromEffect(Deferred.await(disconnect)).pipe(Stream.drain)
              : Stream.never,
          ),
          usageLimits: () => Effect.undefined,
          imageJobs: () => Effect.succeed([]),
          readImage: () => Effect.die("Unexpected image read"),
        };
        const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
          Effect.provideService(OpenCode2Server, {
            withConnection: (use) =>
              Effect.sync(() => {
                leases += 1;
              }).pipe(
                Effect.andThen(use(connection)),
                Effect.ensuring(
                  Effect.sync(() => {
                    leases -= 1;
                  }),
                ),
              ),
            forget: Effect.void,
            connections: Stream.empty,
          }),
        );
        const runtime = yield* adapter.openSession(sessionInput);
        const providerThread = yield* runtime.ensureThread(sessionInput);
        const originalTurn = { ...turnInput, providerThread };
        yield* runtime.startTurn(originalTurn);
        assert.equal(prompts, 1);

        const collected = yield* Effect.forkChild(Stream.runCollect(runtime.events));
        yield* Deferred.succeed(disconnect, undefined);
        yield* Deferred.await(reading);
        const queuedStart = yield* Effect.forkChild(runtime.startTurn(originalTurn));
        yield* TestClock.adjust("14 seconds");
        assert.isUndefined(collected.pollUnsafe());
        assert.isUndefined(queuedStart.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(abandoned);

        const events = yield* Fiber.join(collected);
        const terminal = events.filter((event) => event.type === "turn.terminal");
        assert.lengthOf(terminal, 1);
        assert.deepInclude(terminal[0], {
          status: "failed",
          evidenceKind: "local_failure",
          threadDisposition: "broken",
        });
        assert.equal(terminal[0]?.failure?.class, "transport_error");
        assert.match(terminal[0]!.failure!.message, /did not respond in time/);
        assert.equal(runtime.providerSession.status, "error");
        assert.isUndefined(runtime.providerSession.startupPhase);
        const nextError = yield* Fiber.join(queuedStart).pipe(Effect.flip);
        assert.propertyVal(nextError, "cause", runtime.providerSession.lastError);
        assert.equal(subscriptions, 2);
        assert.equal(leases, 0);

        const replacement = yield* adapter.openSession(sessionInput);
        const replacementThread = yield* replacement.ensureThread(sessionInput);
        yield* replacement.startTurn({ ...turnInput, providerThread: replacementThread });
        assert.equal(prompts, 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer({ cwd }).pipe(Layer.provide(NodeServices.layer)),
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
