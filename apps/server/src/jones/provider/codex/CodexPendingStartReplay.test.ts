import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CodexAdapter from "../../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  makeCodexReplayClientFactory,
  makeReplayServerConfig,
} from "../../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as ControlAdmission from "../../orchestration/ControlAdmission.ts";
import { materializeCodexReplayAppIdentity } from "../../runtimeIdentity/CodexReplayIdentity.ts";
import { sampleUsageFor } from "./CodexSampleUsage.testkit.ts";
import * as ServerSettings from "../../../serverSettings.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const layerNodeServicesWithCrypto = Layer.merge(NodeServices.layer, NodeCrypto.layer);

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeCodexTranscript = Schema.decodeUnknownSync(CodexReplay.CodexAppServerReplayTranscript);

const rootThread = "pre-ack-thread";
const rootTurn = "pre-ack-turn";
const successorTurn = "goal-successor-turn";
const reconciledTurn = "reconciled-turn";
const scenario = "pre-ack-item-reader";
const modelSelection = {
  instanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
};
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const turn = (id: string, status: "inProgress" | "completed") => ({
  id,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1782622440,
  completedAt: status === "inProgress" ? null : 1782622450,
  durationMs: null,
});
const outbound = (
  frame: unknown,
): Extract<CodexReplay.CodexAppServerReplayEntry, { type: "expect_outbound" }> => ({
  type: "expect_outbound",
  frame,
});
const inbound = (
  frame: unknown,
  label?: string,
): Extract<CodexReplay.CodexAppServerReplayEntry, { type: "emit_inbound" }> => ({
  type: "emit_inbound",
  frame,
  ...(label === undefined ? {} : { label }),
});

const commandEntries = (turnId: string, itemId: string) => {
  const item = {
    type: "commandExecution",
    id: itemId,
    command: "pwd",
    cwd: "/workspace",
    processId: "42",
    source: "unifiedExecStartup",
    commandActions: [{ type: "unknown", command: "pwd" }],
  };
  return [
    inbound({
      method: "item/started",
      params: {
        threadId: rootThread,
        turnId,
        startedAtMs: 1782622441000,
        item: {
          ...item,
          status: "inProgress",
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    }),
    inbound({
      method: "item/commandExecution/outputDelta",
      params: { threadId: rootThread, turnId, itemId, delta: "/workspace\n" },
    }),
    inbound({
      method: "item/completed",
      params: {
        threadId: rootThread,
        turnId,
        completedAtMs: 1782622441010,
        item: {
          ...item,
          status: "completed",
          aggregatedOutput: "/workspace\n",
          exitCode: 0,
          durationMs: 10,
        },
      },
    }),
  ];
};

const rootCompletion = inbound({
  method: "turn/completed",
  params: { threadId: rootThread, turn: turn(rootTurn, "completed") },
});
const usageBreakdown = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
  inputTokens,
  cachedInputTokens,
  outputTokens,
  reasoningOutputTokens: 0,
  totalTokens: inputTokens + outputTokens,
});
const usageUpdate = (turnId: string, total: ReturnType<typeof usageBreakdown>, last = total) =>
  inbound({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: rootThread,
      turnId,
      tokenUsage: { total, last, modelContextWindow: 10000 },
    },
  });
type Outcome =
  | "acknowledged"
  | "cancelled"
  | "terminal-after-ack"
  | "overflow-during-replay"
  | "cancelled-during-replay"
  | "goal-successor-during-replay"
  | "goal-successor-after-early-terminal-during-replay";
const gatedReplay = (outcome: Outcome) => outcome.endsWith("during-replay");
const goalSuccessor = (outcome: Outcome) =>
  outcome === "goal-successor-during-replay" ||
  outcome === "goal-successor-after-early-terminal-during-replay";
const reconcilesAdmission = (outcome: Outcome) =>
  outcome === "overflow-during-replay" || outcome === "cancelled-during-replay";
const goalUpdate = (status: "active" | "complete") =>
  inbound({
    method: "thread/goal/updated",
    params: {
      threadId: rootThread,
      turnId: null,
      goal: {
        threadId: rootThread,
        objective: "Finish both turns",
        status,
        tokenBudget: null,
        tokensUsed: 10,
        timeUsedSeconds: 3,
        createdAt: 1782622440,
        updatedAt: 1782622450,
      },
    },
  });
const configRead = (id: number) => [
  outbound({ id, method: "config/read", params: { cwd: "/workspace", includeLayers: false } }),
  inbound({ id, result: { config: {}, origins: {} } }),
];
const turnStart = (id: number) =>
  outbound({
    id,
    method: "turn/start",
    params: {
      threadId: rootThread,
      input: [{ type: "text", text: "Work" }],
      cwd: "/workspace",
      model: modelSelection.model,
      approvalPolicy: {
        granular: {
          mcp_elicitations: true,
          request_permissions: false,
          rules: false,
          sandbox_approval: false,
          skill_approval: false,
        },
      },
      approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" },
      summary: "auto",
      collaborationMode: { mode: "default", settings: { model: modelSelection.model } },
    },
  });
const makeTranscript = (outcome: Outcome) =>
  decodeCodexTranscript(
    materializeCodexReplayAppIdentity({
      provider: "codex",
      protocol: "codex.app-server",
      version: "0.144.0",
      scenario,
      entries: [
        outbound({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "T3 Code", title: "T3 Code", version: "replay" },
            capabilities: {
              experimentalApi: true,
              optOutNotificationMethods: ["turn/diff/updated"],
              extensions: {
                "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
              },
            },
          },
        }),
        inbound({
          id: 1,
          result: {
            userAgent: "Codex/replay",
            codexHome: "/synthetic/codex",
            platformFamily: "unix",
            platformOs: "macos",
          },
        }),
        outbound({ method: "initialized" }),
        ...configRead(2),
        outbound({
          id: 3,
          method: "thread/start",
          params: { config: CodexAdapter.CODEX_THREAD_CONFIG },
        }),
        inbound({
          id: 3,
          result: {
            thread: {
              id: rootThread,
              sessionId: rootThread,
              forkedFromId: null,
              preview: "",
              ephemeral: false,
              modelProvider: "openai",
              createdAt: 1782622440,
              updatedAt: 1782622440,
              status: { type: "idle" },
              path: "/synthetic/root.jsonl",
              cwd: "/workspace",
              cliVersion: "0.144.0",
              source: "vscode",
              threadSource: null,
              agentNickname: null,
              agentRole: null,
              gitInfo: null,
              name: null,
              turns: [],
            },
            model: modelSelection.model,
            modelProvider: "openai",
            serviceTier: null,
            cwd: "/workspace",
            instructionSources: [],
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
            reasoningEffort: "medium",
          },
        }),
        outbound({
          id: 4,
          method: "thread/name/set",
          params: { threadId: rootThread, name: "Reader progress" },
        }),
        inbound({ id: 4, result: {} }),
        ...configRead(5),
        turnStart(6),
        inbound({
          method: "turn/started",
          params: { threadId: rootThread, turn: turn(rootTurn, "inProgress") },
        }),
        inbound({
          method: "turn/started",
          params: { threadId: rootThread, turn: turn("unrelated-turn", "inProgress") },
        }),
        ...commandEntries("unrelated-turn", "unrelated-command"),
        ...(outcome === "terminal-after-ack"
          ? [usageUpdate("unrelated-turn", usageBreakdown(1000, 400, 200))]
          : []),
        ...(goalSuccessor(outcome) ? [goalUpdate("active")] : []),
        ...(gatedReplay(outcome)
          ? [
              inbound({
                method: "turn/plan/updated",
                params: {
                  threadId: rootThread,
                  turnId: rootTurn,
                  explanation: null,
                  plan: [{ step: "Work", status: "inProgress" }],
                },
              }),
            ]
          : []),
        ...commandEntries(rootTurn, "matching-command"),
        // Three unrelated items, one plan and three matching items plus these
        // 505 deltas consume the cumulative 512-event budget before the ACK.
        ...(outcome === "overflow-during-replay"
          ? Array.from({ length: 505 }, () =>
              inbound({
                method: "item/commandExecution/outputDelta",
                params: {
                  threadId: rootThread,
                  turnId: rootTurn,
                  itemId: "matching-command",
                  delta: "",
                },
              }),
            )
          : []),
        ...(outcome === "acknowledged" ||
        outcome === "cancelled" ||
        outcome === "goal-successor-after-early-terminal-during-replay"
          ? [rootCompletion]
          : []),
        inbound({ id: 6, result: { turn: turn(rootTurn, "inProgress") } }, "original-ack"),
        ...(outcome === "terminal-after-ack"
          ? [
              usageUpdate(rootTurn, usageBreakdown(1030, 410, 206), usageBreakdown(20, 5, 4)),
              rootCompletion,
            ]
          : []),
        ...(gatedReplay(outcome) && outcome !== "goal-successor-after-early-terminal-during-replay"
          ? [{ ...rootCompletion, label: "during-replay" }]
          : []),
        ...(goalSuccessor(outcome)
          ? [
              inbound(
                {
                  method: "turn/started",
                  params: { threadId: rootThread, turn: turn(successorTurn, "inProgress") },
                },
                "during-replay",
              ),
              { ...goalUpdate("complete"), label: "finish-successor" },
              inbound({
                method: "turn/completed",
                params: { threadId: rootThread, turn: turn(successorTurn, "completed") },
              }),
            ]
          : []),
        ...(reconcilesAdmission(outcome)
          ? [
              ...configRead(7),
              turnStart(8),
              inbound({ id: 8, result: { turn: turn(reconciledTurn, "inProgress") } }),
              inbound({
                method: "turn/completed",
                params: { threadId: rootThread, turn: turn(reconciledTurn, "completed") },
              }),
            ]
          : []),
        outbound({ id: reconcilesAdmission(outcome) ? 9 : 7, method: "model/list", params: {} }),
        inbound({
          id: reconcilesAdmission(outcome) ? 9 : 7,
          result: { data: [], nextCursor: null },
        }),
      ],
    }),
  );

describe("Codex pre-ACK item reader progress", () => {
  it.effect.each([
    "acknowledged",
    "cancelled",
    "terminal-after-ack",
    "overflow-during-replay",
    "cancelled-during-replay",
    "goal-successor-during-replay",
    "goal-successor-after-early-terminal-during-replay",
  ] as const)("retains item output only for the original %s start", (outcome) =>
    Effect.gen(function* () {
      const transcript = makeTranscript(outcome);
      const preAckHandled = yield* Deferred.make<void>();
      const preAckTerminalHandled = yield* Deferred.make<void>();
      const releaseAck = yield* Deferred.make<void>();
      const rootTerminal = yield* Deferred.make<void>();
      const replayEntered = yield* Deferred.make<void>();
      const releaseReplay = yield* Deferred.make<void>();
      const duringReplayHandled = yield* Deferred.make<void>();
      const successorStarted = yield* Deferred.make<void>();
      const releaseSuccessor = yield* Deferred.make<void>();
      const reconciledTerminal = yield* Deferred.make<void>();
      const clientReady = yield* Deferred.make<CodexClient.CodexAppServerClient["Service"]>();
      const requestedMethods: Array<string> = [];
      const driver = yield* CodexReplay.makeReplayDriver(transcript, {
        beforeEmitInbound: (entry) =>
          entry.label === "original-ack"
            ? Deferred.await(releaseAck)
            : entry.label === "during-replay"
              ? Deferred.await(replayEntered)
              : entry.label === "finish-successor"
                ? Deferred.await(releaseSuccessor)
                : Effect.void,
      });
      const replayFactory = makeCodexReplayClientFactory({ transcript, driver });
      // Only filesystem dependencies are inert. The adapter, RPC correlation,
      // notification dispatch and serialized protocol reader are all real.
      const fileSystem = FileSystem.makeNoop({
        makeTempDirectoryScoped: () => Effect.succeed("/synthetic/pre-ack-reader"),
        makeDirectory: () => Effect.void,
        exists: () => Effect.succeed(false),
      });
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* makeReplayServerConfig(scenario).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      const adapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: modelSelection.instanceId,
        settings: yield* decodeCodexSettings({}),
        environment: {},
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator: {
          ...idAllocator,
          allocate: {
            ...idAllocator.allocate,
            // Allocation is reached only inside the replayed plan handler,
            // after the original ACK has registered its native turn.
            plan: (input) =>
              idAllocator.allocate.plan(input).pipe(
                Effect.tap(() => Deferred.succeed(replayEntered, undefined)),
                Effect.tap(() => Deferred.await(releaseReplay)),
              ),
          },
        },
        serverConfig,
        sampleUsage: yield* sampleUsageFor(serverConfig).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
        clientFactory: {
          open: (input) =>
            replayFactory.open(input).pipe(
              Effect.tap((client) => Deferred.succeed(clientReady, client)),
              Effect.map((client): CodexClient.CodexAppServerClient["Service"] => ({
                ...client,
                request: (method, payload) => {
                  requestedMethods.push(method);
                  return client.request(method, payload);
                },
                handleServerNotification: (method, handler) =>
                  client.handleServerNotification(method, (payload) =>
                    handler(payload).pipe(
                      Effect.tap(() =>
                        method === "item/completed" &&
                        typeof payload === "object" &&
                        payload !== null &&
                        "turnId" in payload &&
                        payload.turnId === rootTurn
                          ? Deferred.succeed(preAckHandled, undefined)
                          : Effect.void,
                      ),
                      Effect.tap(() => {
                        if (typeof payload !== "object" || payload === null) return Effect.void;
                        if (
                          outcome === "goal-successor-after-early-terminal-during-replay" &&
                          method === "turn/completed" &&
                          "turn" in payload &&
                          typeof payload.turn === "object" &&
                          payload.turn !== null &&
                          "id" in payload.turn &&
                          payload.turn.id === rootTurn
                        )
                          return Deferred.succeed(preAckTerminalHandled, undefined);
                        if (
                          "turn" in payload &&
                          typeof payload.turn === "object" &&
                          payload.turn !== null &&
                          "id" in payload.turn &&
                          ((goalSuccessor(outcome) &&
                            method === "turn/started" &&
                            payload.turn.id === successorTurn) ||
                            (reconcilesAdmission(outcome) &&
                              method === "turn/completed" &&
                              payload.turn.id === rootTurn))
                        )
                          return Deferred.succeed(duringReplayHandled, undefined);
                        return Effect.void;
                      }),
                    ),
                  ),
              })),
            ),
        },
      });
      const threadId = ThreadId.make("pre-ack-reader-app-thread");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("pre-ack-reader-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      const reconciledTurnId = idAllocator.derive.providerTurn({
        driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
        nativeTurnId: reconciledTurn,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "turn.terminal"
                ? Deferred.succeed(rootTerminal, undefined)
                : Effect.void,
            ),
            Effect.andThen(
              event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === successorTurn
                ? Deferred.succeed(successorStarted, undefined)
                : Effect.void,
            ),
            Effect.andThen(
              event.type === "turn.terminal" && event.providerTurnId === reconciledTurnId
                ? Deferred.succeed(reconciledTerminal, undefined)
                : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      const turnInput: ProviderAdapter.ProviderAdapterTurnInput = {
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("pre-ack-reader-project"),
          title: "Reader progress",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("pre-ack-reader-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("pre-ack-reader-attempt"),
        rootNodeId: NodeId.make("pre-ack-reader-node"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("pre-ack-reader-message"),
          text: "Work",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      };
      const start = yield* runtime.startTurn(turnInput).pipe(Effect.result, Effect.forkScoped);
      // Wait for real notification handlers to finish, not just for the replay
      // transport to enqueue their frames. The original RPC is still withheld.
      yield* Deferred.await(preAckHandled);
      if (outcome === "goal-successor-after-early-terminal-during-replay")
        yield* Deferred.await(preAckTerminalHandled);
      assert.isUndefined(start.pollUnsafe());
      assert.isFalse(events.some((event) => event.type === "turn_item.updated"));
      if (outcome === "cancelled") yield* Fiber.interrupt(start);
      yield* Deferred.succeed(releaseAck, undefined);
      if (gatedReplay(outcome)) {
        yield* Deferred.await(replayEntered);
        yield* Deferred.await(duringReplayHandled);
        assert.isUndefined(start.pollUnsafe());
        assert.isFalse(events.some((event) => event.type === "plan.updated"));
        if (goalSuccessor(outcome))
          assert.isFalse(
            events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === successorTurn,
            ),
          );
        if (outcome === "cancelled-during-replay") yield* Fiber.interrupt(start);
        yield* Deferred.succeed(releaseReplay, undefined);
      }
      if (reconcilesAdmission(outcome)) {
        if (outcome === "overflow-during-replay")
          assert.equal((yield* Fiber.join(start))._tag, "Failure");
        else assert.equal((yield* Fiber.await(start))._tag, "Failure");
        yield* Deferred.await(rootTerminal);
        // A fresh, explicitly submitted attempt must pass admission after the
        // original ACK and terminal; the failed attempt itself is never resent.
        yield* runtime.startTurn({
          ...turnInput,
          runId: RunId.make("reconciled-run"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: RunAttemptId.make("reconciled-attempt"),
          rootNodeId: NodeId.make("reconciled-node"),
        });
        yield* Deferred.await(reconciledTerminal);
      } else if (outcome !== "cancelled") {
        assert.equal((yield* Fiber.join(start))._tag, "Success");
        if (goalSuccessor(outcome)) {
          yield* Deferred.await(successorStarted);
          const successor = events.flatMap((event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === successorTurn
              ? [event.providerTurn]
              : [],
          );
          assert.lengthOf(successor, 1);
          assert.equal(successor[0]!.ordinal, 2);
          assert.equal(successor[0]!.runAttemptId, turnInput.attemptId);
          // Expire the predecessor's hold timer while the successor is still
          // active. Consuming the hold must prevent premature run settlement.
          yield* TestClock.adjust("5 seconds");
          assert.isFalse(events.some((event) => event.type === "turn.terminal"));
          yield* Deferred.succeed(releaseSuccessor, undefined);
        }
        yield* Deferred.await(rootTerminal);
      } else {
        assert.equal((yield* Fiber.await(start))._tag, "Failure");
      }
      const client = yield* Deferred.await(clientReady);
      assert.deepEqual(yield* client.request("model/list", {}), { data: [], nextCursor: null });
      assert.deepEqual(yield* Ref.get(driver.state), {
        cursor: transcript.entries.length,
        failure: null,
      });
      // ACK/replay progress never depends on advancing a timeout. Only the
      // successor case advances the clock, after replay, to check hold consumption.
      assert.equal(
        DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(now),
        goalSuccessor(outcome) ? 5_000 : 0,
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "unrelated-command",
        ),
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === "unrelated-turn",
        ),
      );
      if (outcome === "cancelled") {
        assert.isFalse(
          events.some(
            (event) =>
              event.type === "turn_item.updated" ||
              event.type === "provider_turn.updated" ||
              event.type === "command_output.delta" ||
              event.type === "turn.terminal",
          ),
        );
        return;
      }
      if (reconcilesAdmission(outcome)) {
        const terminals = events.flatMap((event) =>
          event.type === "turn.terminal" ? [event] : [],
        );
        assert.equal(terminals.length, 2);
        assert.equal(terminals[0]!.evidenceKind, "local_failure");
        assert.equal(terminals[1]!.providerTurnId, reconciledTurnId);
        assert.equal(terminals[1]!.status, "completed");
        assert.isFalse(
          events.some(
            (event) =>
              event.type === "command_output.delta" ||
              (event.type === "turn_item.updated" &&
                event.turnItem.nativeItemRef?.nativeId === "matching-command"),
          ),
        );
        return;
      }
      if (goalSuccessor(outcome)) {
        assert.notInclude(requestedMethods, "thread/goal/set");
        assert.notInclude(requestedMethods, "turn/interrupt");
        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.equal(
          terminal?.providerTurnId,
          idAllocator.derive.providerTurn({
            driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
            nativeTurnId: successorTurn,
          }),
        );
      }
      if (outcome === "terminal-after-ack") {
        const completedTurn = events.find(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === rootTurn &&
            event.providerTurn.status === "completed",
        );
        assert.deepEqual(
          completedTurn?.type === "provider_turn.updated"
            ? completedTurn.providerTurn.turnTokenUsage
            : undefined,
          {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 30,
            cachedInputTokens: 10,
            outputTokens: 6,
            reasoningTokens: 0,
            models: [modelSelection.model],
          },
        );
      }
      const completed = events.filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "completed" &&
          event.turnItem.output === "/workspace\n",
      );
      assert.lengthOf(completed, 1);
      assert.equal(
        events.filter(
          (event) => event.type === "command_output.delta" && event.chunk === "/workspace\n",
        ).length,
        1,
      );
      assert.equal(events.filter((event) => event.type === "turn.terminal").length, 1);
      const terminalIndex = events.findIndex((event) => event.type === "turn.terminal");
      const deltaIndex = events.findIndex((event) => event.type === "command_output.delta");
      assert.isAbove(
        deltaIndex,
        events.findIndex((event) => event.type === "turn_item.updated"),
      );
      assert.isAbove(events.indexOf(completed[0]!), deltaIndex);
      assert.isAbove(terminalIndex, events.indexOf(completed[0]!));
      if (goalSuccessor(outcome)) {
        const predecessorCompletedIndex = events.findIndex(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === rootTurn &&
            event.providerTurn.status === "completed",
        );
        assert.isAbove(predecessorCompletedIndex, events.indexOf(completed[0]!));
        assert.isAbove(
          events.findIndex(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === successorTurn,
          ),
          predecessorCompletedIndex,
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layerIdAllocatorWithRandom,
          McpProviderSessions.layer,
          ControlAdmission.layer,
          ServerSettings.layerTest(),
          layerNodeServicesWithCrypto,
        ),
      ),
    ),
  );
});
