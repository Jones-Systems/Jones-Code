import { assert, it } from "@effect/vitest";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type * as Replay from "effect-codex-app-server/replay";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { buildCodexTurnStartParams } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ConversationPolicy from "../conversationWorkspace/ConversationPolicy.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const nativeThreadId = "native-attach";
const nativeTurnId = "attach-turn";
const prompt = "Attach a checkout";

const started = (item: object): Replay.CodexAppServerReplayEntry => ({
  type: "emit_inbound",
  label: "item/started",
  frame: {
    method: "item/started",
    params: {
      threadId: nativeThreadId,
      turnId: nativeTurnId,
      startedAtMs: 1782622441000,
      item,
    },
  },
});
const attachCall = started({
  type: "mcpToolCall",
  id: "attach-call",
  server: "t3-code",
  tool: "t3_worktree_handoff",
  status: "inProgress",
  arguments: { clientRequestId: "attach", continuationPrompt: "Continue" },
});
const runningCommand = started({
  type: "commandExecution",
  id: "running-command",
  command: "sleep 600",
  cwd: "/workspace",
  processId: "42",
  source: "unifiedExecStartup",
  commandActions: [{ type: "unknown", command: "sleep 600" }],
  status: "inProgress",
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
});

// The bind ends its own caller's turn.
const interruptedTurn: ReadonlyArray<Replay.CodexAppServerReplayEntry> = [
  {
    type: "expect_outbound",
    label: "turn/interrupt",
    frame: {
      id: 4,
      method: "turn/interrupt",
      params: { threadId: nativeThreadId, turnId: nativeTurnId },
    },
  },
  { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
  {
    type: "emit_inbound",
    label: "turn/completed",
    frame: {
      method: "turn/completed",
      params: {
        threadId: nativeThreadId,
        turn: Codex.makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
      },
    },
  },
  {
    type: "expect_outbound",
    label: "thread/unsubscribe",
    frame: { id: 5, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
  },
  {
    type: "emit_inbound",
    label: "thread/unsubscribe",
    frame: { id: 5, result: { status: "unsubscribed" } },
  },
  {
    type: "emit_inbound",
    label: "thread/closed",
    frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
  },
];

// Codex acknowledges every turn/start before it starts the turn, with no start time. Replays
// that fill the time in skip the Stop observer the adapter keeps for the rest of that turn.
const makeTranscript = Effect.fnUntraced(function* (scenario: string, cwd: string, busy: boolean) {
  const start = yield* buildCodexTurnStartParams({
    nativeThreadId,
    codexInput: [{ type: "text", text: prompt }],
    runtimePolicy: { cwd, runtimeMode: "full-access", interactionMode: "default" },
    modelSelection,
  });
  return Codex.withCodexSetup(
    Codex.makeCodexReplayTranscript({
      scenario,
      entries: [
        ...Codex.codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt, cwd }).map((entry) =>
          entry.type === "runtime_exit" || entry.label !== "turn/start"
            ? entry
            : entry.type === "expect_outbound"
              ? { ...entry, frame: { id: 3, method: "turn/start", params: start } }
              : {
                  ...entry,
                  frame: {
                    id: 3,
                    result: {
                      turn: {
                        ...Codex.makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                        startedAt: null,
                      },
                    },
                  },
                },
        ),
        ...(busy ? [runningCommand] : []),
        attachCall,
        ...(busy ? [] : interruptedTurn),
      ],
    }),
  );
});

// regression: #15993 covers a Claude thread that releases its own session. Codex threads were
// refused as busy during every turn, so none of them could attach a checkout.
it.live.each([
  { name: "attaches a checkout from a Codex tool call", busy: false },
  { name: "refuses to attach while a Codex command still runs", busy: true },
])("$name", ({ busy }) =>
  Effect.gen(function* () {
    const key = `codex-attach-${busy ? "busy" : "idle"}`;
    const cwd = yield* checkpointWorkspace(key);
    const worktreePath = yield* checkpointWorkspace(`${key}-checkout`);
    const threadId = ThreadId.make(key);
    const detached = yield* Deferred.make<void>();
    const transcript = yield* makeTranscript(key, cwd, busy);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}:create`),
        threadId,
        projectId: ProjectId.make(key),
        title: Codex.CODEX_TEST_THREAD_TITLE,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const callRunning = yield* awaitEvent(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "dynamic_tool" &&
          event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}:message`),
        threadId,
        messageId: MessageId.make(key),
        text: prompt,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(callRunning);

      const runSettled = yield* awaitEvent(
        (event) => event.type === "run.updated" && event.payload.status === "interrupted",
      );
      const commandId = CommandId.make(`${key}:attach`);
      const attach = orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          branch: `t3/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        })
        .pipe(Effect.provideService(ConversationPolicy.CurrentHandoffBinding, commandId));

      if (busy) {
        const error = yield* Effect.flip(attach);
        assert.isTrue(
          error._tag === "OrchestratorDispatchError" &&
            ConversationPolicy.isHandoffBlocked(error.cause) &&
            error.cause.reason === "busy",
        );
        const refused = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(refused.thread.worktreePath);
        assert.equal(refused.runs.at(-1)?.status, "running");
        return;
      }

      yield* attach;
      yield* worker.drain();
      yield* Fiber.join(runSettled);
      // A drain cannot join the detach if the daemon already claimed it.
      yield* Deferred.await(detached);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.worktreePath, worktreePath);
      assert.equal(projection.runs.at(-1)?.status, "interrupted");
      const call = projection.turnItems.find((item) => item.type === "dynamic_tool");
      assert.equal(call?.status, "interrupted");
      assert.isNotNull(call?.completedAt);
      assert.deepEqual(
        derivePendingBackgroundWork({
          latestRun: projection.runs.at(-1),
          providerThreads: projection.providerThreads,
          turnItems: projection.turnItems,
          activeProviderThreadId: projection.thread.activeProviderThreadId,
          runs: projection.runs,
        }),
        [],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: key, runtimePolicyOverride: { cwd } },
          Codex.layer({ transcript }),
          {
            onSessionDetached: (input) =>
              input.threadId === threadId
                ? Deferred.succeed(detached, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        ),
      ),
    );
  }),
);
