import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OpenCodeClient } from "@opencode/client/effect";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OpenCodeRuntime } from "../OpenCodeRuntime.ts";
import * as OpenCode2Adapter from "../v2/adapter.ts";
import { OpenCode2Client } from "../v2/OpenCode2Client.ts";
import * as OpenCode2Server from "../v2/OpenCode2Server.ts";

const cwd = "/work/opencode";
// A fake server process that exits once its scope's cleanup stops it.
const exitOnClose = Effect.gen(function* () {
  const exited = yield* Deferred.make<number>();
  yield* Effect.addFinalizer(() => Deferred.succeed(exited, 0));
  return Deferred.await(exited);
});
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
    "settles the turn and retires the process when %s stays silent",
    (stallAt) =>
      Effect.gen(function* () {
        const disconnect = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const abandoned = yield* Deferred.make<void>();
        const retirementRequested = yield* Deferred.make<void>();
        const firstProcessExit = yield* Deferred.make<number>();
        let subscriptions = 0;
        let launches = 0;
        let sessions = 0;
        let prompts = 0;
        const stall = Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)),
        );
        const client = {
          server: { info: () => Effect.succeed({ version: "2.0.28" }) },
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
        const api = {
          client,
          events: Effect.sync(() =>
            ++subscriptions === 1
              ? Stream.fromEffect(Deferred.await(disconnect)).pipe(Stream.drain)
              : Stream.never,
          ),
          usageLimits: () => Effect.undefined,
          imageJobs: () => Effect.succeed([]),
          readImage: () => Effect.die("Unexpected image read"),
          runningScripts: () => Effect.succeed({ data: [] }),
          cancelScript: () => Effect.void,
        };
        const server = yield* OpenCode2Server.make({
          binaryPath: "opencode",
          serverUrl: "",
          serverPassword: "",
          directory: cwd,
          environment: {},
        }).pipe(
          Effect.provideService(OpenCode2Client, { connect: () => Effect.succeed(api) }),
          Effect.provideService(OpenCodeRuntime, {
            startOpenCodeServerProcess: ({ verify }) =>
              Effect.gen(function* () {
                const launch = ++launches;
                const url = `http://127.0.0.1:${4000 + launch}`;
                if (launch === 1) {
                  yield* Effect.addFinalizer(() =>
                    Deferred.succeed(retirementRequested, undefined).pipe(Effect.asVoid),
                  );
                }
                return {
                  url,
                  version: yield* verify!(url),
                  isRunning: Effect.sync(() =>
                    launch === 1 ? !Deferred.isDoneUnsafe(firstProcessExit) : true,
                  ),
                  exitCode: launch === 1 ? Deferred.await(firstProcessExit) : yield* exitOnClose,
                };
              }),
            connectToOpenCodeServer: () => Effect.die("Unexpected server connection"),
            runOpenCodeCommand: () => Effect.die("Unexpected CLI command"),
            createOpenCodeSdkClient: () => {
              throw new Error("Unexpected SDK client creation");
            },
            loadOpenCodeInventory: () => Effect.die("Unexpected inventory read"),
            loadOpenCodeSkills: () => Effect.die("Unexpected skills read"),
          }),
        );
        const firstConnection = yield* server.withConnection(Effect.succeed);
        const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const runtime = yield* adapter.openSession(sessionInput);
        const providerThread = yield* runtime.ensureThread(sessionInput);
        const originalTurn = { ...turnInput, providerThread };
        yield* runtime.startTurn(originalTurn);
        assert.equal(prompts, 1);

        const collected = yield* Effect.forkChild(Stream.runCollect(runtime.events));
        yield* Deferred.succeed(disconnect, undefined);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("299 seconds");
        const queuedStart = yield* Effect.forkChild(runtime.startTurn(originalTurn));
        assert.isUndefined(collected.pollUnsafe());
        assert.isUndefined(queuedStart.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(abandoned);
        yield* Deferred.await(retirementRequested);
        // An unconfirmed exit still lets the session settle, while the owner remains fenced.
        yield* TestClock.adjust("5 seconds");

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
        assert.equal(launches, 1);

        const borrowing = yield* Effect.forkChild(server.withConnection(Effect.succeed));
        yield* TestClock.adjust("1 second");
        assert.isUndefined(borrowing.pollUnsafe());
        assert.equal(launches, 1);
        yield* Deferred.succeed(firstProcessExit, 0);
        const replacementConnection = yield* Fiber.join(borrowing);
        assert.notStrictEqual(replacementConnection, firstConnection);
        assert.notEqual(replacementConnection.url, firstConnection.url);
        assert.equal(launches, 2);

        const replacement = yield* adapter.openSession(sessionInput);
        const replacementThread = yield* replacement.ensureThread(sessionInput);
        yield* replacement.startTurn({ ...turnInput, providerThread: replacementThread });
        assert.equal(prompts, 2);
        assert.equal(launches, 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer({ cwd }).pipe(Layer.provide(NodeServices.layer)),
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
