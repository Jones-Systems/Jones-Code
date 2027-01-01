import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Requests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_DEFAULT_INSTANCE_ID,
  ClaudeProviderCapabilities,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderContinuationService from "../../orchestration-v2/ProviderContinuationService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const threadId = ThreadId.make("idle");
const messageId = MessageId.make("wake");
const detail = "Background build finished with 17 tests passed.";
const admission = new Orchestrator.OrchestratorProjectionError({
  threadId,
  cause: new SqliteReaderAdmissionError({ reason: "queue-full" }),
});
const locked = new Orchestrator.OrchestratorProjectionError({
  threadId,
  cause: { errcode: 5 },
});

const create = (id: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId: ProjectId.make("project"),
      title: id,
      modelSelection: { instanceId: CLAUDE_DEFAULT_INSTANCE_ID, model: "claude-sonnet-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return orchestrator;
  });

function fixture() {
  const idle = Quiescence.makeController();
  const state = {
    reads: 0,
    failures: 1,
    current: true,
    clears: 0,
    supersedeOnRead: false,
    error: admission,
    loseReply: false,
  };
  const sent: Array<{ threadId: ThreadId; text: string; messageId: MessageId }> = [];
  const request: Requests.ProviderContinuationRequest = {
    threadId,
    providerThreadId: ProviderThreadId.make("provider"),
    driver: CLAUDE_PROVIDER,
    messageId,
    detail,
    dispatchIfCurrent: (effect) =>
      Effect.suspend(() => (state.current ? Effect.asSome(effect) : Effect.succeedNone)),
    clearIfCurrent: () =>
      Effect.sync(() => {
        state.clears++;
        state.current = false;
      }),
  };
  const runtime = Replay.layerWithRegistryAndServices(
    { name: "claude-wake-read" },
    Registry.layerSingle({
      driver: CLAUDE_PROVIDER,
      instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("This test stops at dispatch"),
    }),
    { runEffectWorker: false, continuationRequestsLayer: Requests.layer },
  );
  const worker = ProviderContinuationService.layer.pipe(
    Layer.updateService(ThreadManagementService.ThreadManagementService, (threads) => ({
      ...threads,
      getThreadRecords: (id, fields, filter) =>
        Effect.suspend(() => {
          if (id === threadId && ++state.reads <= state.failures) return Effect.fail(state.error);
          if (state.supersedeOnRead) state.current = false;
          return threads.getThreadRecords(id, fields, filter);
        }),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type !== "message.dispatch") return yield* Effect.die("Unexpected command");
          sent.push({
            threadId: command.threadId,
            text: command.text,
            messageId: command.messageId,
          });
          const committed = yield* threads.dispatch(command);
          // Even a matching error is ambiguous once the command may have committed.
          if (state.loseReply) return yield* admission;
          return committed;
        }),
    })),
    Layer.provideMerge(runtime),
    Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
    Layer.provide(Layer.succeed(Quiescence.Quiescence, idle.tracker)),
  );
  return { worker, state, request, sent, drain: idle.awaitIdle };
}

describe("Claude wake read", () => {
  it.effect.each([
    ["refused reader", admission],
    ["locked database", locked],
  ] as const)("delivers the exact result once after a %s", ([, error]) => {
    const { worker, state, request, sent, drain } = fixture();
    state.error = error;
    return Effect.gen(function* () {
      const requests = yield* Requests.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* drain;
      const pending = requests.settled!(threadId);
      yield* TestClock.adjust("1 minute");
      yield* drain;
      assert.deepEqual(sent, [{ threadId, text: detail, messageId }]);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.messages.map(({ id, text }) => ({ id, text })),
        [{ id: messageId, text: detail }],
      );
      assert.isDefined(pending);
      assert.equal(state.reads, 2);
      assert.equal(state.clears, 0);
      assert.isUndefined(requests.settled!(threadId));
    }).pipe(Effect.provide(worker));
  });

  it.effect.each(["superseded", "replaced during reread", "archived", "deleted"] as const)(
    "skips dispatch if the wake or thread is %s",
    (change) => {
      const { worker, state, request, sent, drain } = fixture();
      return Effect.gen(function* () {
        const requests = yield* Requests.ProviderContinuationRequests;
        const orchestrator = yield* create(threadId);
        yield* requests.offer(request);
        yield* drain;
        assert.equal(state.clears, 0);
        if (change === "superseded") state.current = false;
        else if (change === "replaced during reread") state.supersedeOnRead = true;
        else
          yield* orchestrator.dispatch({
            type: change === "archived" ? "thread.archive" : "thread.delete",
            threadId,
            commandId: CommandId.make(change),
          });
        yield* TestClock.adjust("1 minute");
        yield* drain;
        assert.deepEqual(sent, []);
        assert.equal(state.reads, change === "superseded" ? 1 : 2);
        assert.equal(state.clears, change === "archived" || change === "deleted" ? 1 : 0);
        assert.isUndefined(requests.settled!(threadId));
      }).pipe(Effect.provide(worker));
    },
  );

  it.effect.each(["lost reply", "permanent read error"] as const)("does not retry a %s", (mode) => {
    const { worker, state, request, sent, drain } = fixture();
    state.loseReply = mode === "lost reply";
    if (state.loseReply) state.failures = 0;
    else
      state.error = new Orchestrator.OrchestratorProjectionError({
        threadId,
        cause: new Error("queue-full"),
      });
    return Effect.gen(function* () {
      const requests = yield* Requests.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* TestClock.adjust("1 minute");
      yield* drain;
      assert.equal(state.reads, 1);
      assert.lengthOf(sent, state.loseReply ? 1 : 0);
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).messages,
        state.loseReply ? 1 : 0,
      );
      assert.equal(state.clears, 1);
      assert.isUndefined(requests.settled!(threadId));
    }).pipe(Effect.provide(worker));
  });

  it.effect("releases the lane while repeated admission failures back off", () => {
    const { worker, state, request, sent, drain } = fixture();
    state.failures = 9;
    return Effect.gen(function* () {
      const requests = yield* Requests.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* TestClock.adjust("300 millis");
      yield* drain;
      assert.equal(state.reads, 3);
      const other = ThreadId.make("other");
      yield* create(other);
      yield* requests.offer({
        ...request,
        threadId: other,
        messageId: MessageId.make("other-wake"),
      });
      yield* drain;
      assert.deepEqual(
        sent.map((command) => command.threadId),
        [other],
      );
      yield* TestClock.adjust("25 seconds");
      yield* drain;
      assert.equal(state.reads, 10);
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).messages, 1);
      assert.deepEqual(
        sent.map((command) => command.threadId),
        [other, threadId],
      );
    }).pipe(Effect.provide(worker));
  });
});
