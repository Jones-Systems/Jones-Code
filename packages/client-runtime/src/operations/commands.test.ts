import { ComposerContextId } from "@t3tools/contracts/composerContext";
import * as DateTime from "effect/DateTime";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  type PersistChatAttachmentsResult,
} from "@t3tools/contracts/chatAttachment";
import {
  GitCommandError,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@t3tools/contracts/git";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2GetThreadProjectionInput,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectMutation } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as RpcClientError from "effect/rpc/RpcClientError";

import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { isUsedInBackground } from "../connection/backgroundUse.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import * as RpcSession from "../rpc/session.ts";
import type { EnvironmentRpcFailure } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { EnvironmentThreads } from "../state/environmentThreads.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "../state/threadState.ts";
import {
  v2MessageRow,
  v2Now,
  v2Projection,
  v2ThreadId,
} from "../state/orchestrationV2TestFixtures.ts";
import { isAtomCommandOutcomeUnknown } from "../state/runtime.ts";
import {
  confirmSideChatTurn,
  editQueuedRun,
  forkSideChat,
  interruptThreadTurn,
  promoteQueuedRun,
  reorderActiveThread,
  revertThreadCheckpoint,
  resumeThreadQueue,
  startThreadTurn,
  prepareThreadTurn,
  dispatchPreparedThreadTurn,
  prepareImportedHistoryMessage,
  stopThreadSession,
} from "./commands.ts";

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

const layerTestCrypto = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
};

const makeSupervisor = Effect.fn("TestEnvironmentCommands.makeSupervisor")(function* (input: {
  readonly listRefs?: (
    input: VcsListRefsInput,
  ) => Effect.Effect<VcsListRefsResult, EnvironmentRpcFailure<typeof WS_METHODS.vcsListRefs>>;
  readonly onLaunch?: () => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly onDispatch?: () => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly persistAttachments?: () => Effect.Effect<PersistChatAttachmentsResult>;
  readonly commands: OrchestrationV2Command[];
  readonly projects: ProjectMutation[];
  readonly launches?: OrchestrationV2ThreadLaunchInput[];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly projectionRequests?: ThreadId[];
  readonly advertiseServerResolvedCommandContext?: boolean;
  readonly advertiseAccountAutoRouting?: boolean;
  readonly advertiseWorktreeAuto?: boolean;
  readonly projectionInputs?: OrchestrationV2GetThreadProjectionInput[];
  readonly advertiseThreadStop?: boolean;
  readonly guardedActiveReorder?: boolean;
  readonly advertiseQueuedRunStart?: boolean;
  readonly advertiseQueuedToolBoundaryDelivery?: boolean;
}) {
  const client = {
    [WS_METHODS.assetsPersistChatAttachments]: input.persistAttachments ?? (() => Effect.never),
    [WS_METHODS.vcsListRefs]: input.listRefs ?? (() => Effect.never),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        input.commands.push(command);
        yield* input.onDispatch?.() ?? Effect.void;
        return { sequence: input.commands.length };
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (
      requestInput: OrchestrationV2GetThreadProjectionInput,
    ) =>
      Effect.sync(() => {
        input.projectionRequests?.push(requestInput.threadId);
        input.projectionInputs?.push(requestInput);
        return input.projection ?? v2Projection;
      }),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (launchInput: OrchestrationV2ThreadLaunchInput) =>
      Effect.gen(function* () {
        input.launches?.push(launchInput);
        yield* input.onLaunch?.() ?? Effect.void;
        return {
          threadId: launchInput.threadId ?? v2ThreadId,
          projection: input.projection ?? v2Projection,
          resumed: false,
        };
      }),
    [WS_METHODS.projectsMutate]: (mutation: ProjectMutation) =>
      Effect.sync(() => {
        input.projects.push(mutation);
        return {
          id: mutation.projectId,
          title: mutation.type === "project.create" ? mutation.title : "Project",
          workspaceRoot:
            mutation.type === "project.create" ? mutation.workspaceRoot : "/workspace/project",
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-06-06T00:00:00.000Z",
          updatedAt: "2026-06-06T00:00:00.000Z",
          deletedAt: null,
        };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          repositoryIdentity: true,
          threadActiveReorder: true,
          ...(input.guardedActiveReorder ? { threadActiveReorderExpectedPosition: true } : {}),
          serverResolvedCommandContext: input.advertiseServerResolvedCommandContext === true,
          ...(input.advertiseWorktreeAuto === undefined
            ? {}
            : { accountAutoRoutingWorktree: input.advertiseWorktreeAuto }),
          ...(input.advertiseAccountAutoRouting === undefined
            ? {}
            : { accountAutoRouting: input.advertiseAccountAutoRouting }),
          ...(input.advertiseQueuedRunStart === undefined
            ? {}
            : { queuedRunStart: input.advertiseQueuedRunStart }),
          ...(input.advertiseQueuedToolBoundaryDelivery === true
            ? { queuedToolBoundaryDelivery: true }
            : {}),
          ...(input.advertiseThreadStop === true ? { threadStop: true } : {}),
        },
      },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    socketOpened: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(CONNECTED_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

describe("V2 environment commands", () => {
  it.effect.each([false, true, undefined])(
    "preserves composer selection intent %s through ordinary, immediate and imported dispatch",
    (modelSelectionExplicit) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [] });
        for (const dispatchMode of ["auto", "start"] as const) {
          yield* startThreadTurn({
            commandId: CommandId.make("composer-" + dispatchMode),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make("composer-" + dispatchMode),
              role: "user",
              text: "continue",
              attachments: [],
            },
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex-compatible-b"),
              model: "gpt-6-astra",
            },
            ...(modelSelectionExplicit === undefined ? {} : { modelSelectionExplicit }),
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode,
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        }
        const imported = yield* prepareImportedHistoryMessage({
          commandId: CommandId.make("composer-imported"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("composer-imported"),
            role: "user",
            text: "continue imported work",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex-compatible-b"),
            model: "gpt-6-astra",
          },
          ...(modelSelectionExplicit === undefined ? {} : { modelSelectionExplicit }),
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        commands.push(imported);
        expect(commands).toHaveLength(3);
        for (const command of commands) {
          expect(command.type).toBe("message.dispatch");
          if (command.type !== "message.dispatch") throw new Error("Expected message dispatch");
          expect(command.modelSelection?.instanceId).toBe("codex-compatible-b");
          expect(command.modelSelectionExplicit).toBe(modelSelectionExplicit);
          if (modelSelectionExplicit === undefined)
            expect(command).not.toHaveProperty("modelSelectionExplicit");
        }
      }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("returns the persisted image and context used in an acknowledged queued edit", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make("stored-image"),
        name: "one.png",
        mimeType: "image/png",
        sizeBytes: 1,
      };
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        persistAttachments: () => Effect.succeed({ attachments: [image] }),
      });
      const draft = {
        ...image,
        id: ChatAttachmentId.make("draft"),
        dataUrl: "data:image/png;base64,AA==",
      };
      const result = yield* editQueuedRun({
        threadId: v2ThreadId,
        runId: RunId.make("queued"),
        text: "changed",
        edit: {
          messageId: MessageId.make("message"),
          attachments: [draft],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "image",
                label: image.name,
                name: image.name,
                mimeType: image.mimeType,
                sizeBytes: image.sizeBytes,
                contextId: ComposerContextId.make("image_draft"),
                attachmentId: draft.id,
              },
            ],
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(result.attachments).toEqual([image]);
      expect(result.context?.records[0]).toMatchObject({ attachmentId: image.id });
      expect(commands[0]).toMatchObject({
        type: "queued-run.edit",
        attachments: result.attachments,
        context: result.context,
      });
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("withholds start-one without its capability while explicit resume survives", () =>
    Effect.gen(function* () {
      for (const advertiseQueuedRunStart of [undefined, false]) {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          ...(advertiseQueuedRunStart === undefined ? {} : { advertiseQueuedRunStart }),
          advertiseThreadStop: true,
          advertiseQueuedToolBoundaryDelivery: true,
        });
        const threadId = ThreadId.make("thread-1");
        const failure = yield* resumeThreadQueue({
          commandId: CommandId.make("unsupported-start"),
          threadId,
          runId: RunId.make("selected"),
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.flip,
        );
        expect(failure._tag).toBe("QueuedRunStartUnavailableError");
        expect(commands).toEqual([]);
        yield* resumeThreadQueue({ commandId: CommandId.make("resume-only"), threadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(commands).toEqual([{ type: "queue.resume", commandId: "resume-only", threadId }]);
      }
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("distinguishes sending a selected queued message from resuming queue order", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        advertiseQueuedRunStart: true,
      });
      const threadId = ThreadId.make("thread-1");
      yield* resumeThreadQueue({
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: RunId.make("selected"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      yield* resumeThreadQueue({
        commandId: CommandId.make("resume-queue"),
        threadId,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        { type: "queued-run.start", commandId: "send-selected", threadId, runId: "selected" },
        { type: "queue.resume", commandId: "resume-queue", threadId },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each([true, false])(
    "negotiates expected active position with the server (%s)",
    (supported) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          guardedActiveReorder: supported,
        });
        const input = {
          threadId: v2ThreadId,
          commandId: CommandId.make("guarded-reorder"),
          orderKey: "g",
        };
        const expectedPosition = { orderKey: null, anchorEpochMs: 123 } as const;
        const result = yield* reorderActiveThread({ ...input, expectedPosition }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );
        if (supported) {
          expect(Exit.isSuccess(result)).toBe(true);
          expect(commands).toEqual([{ type: "thread.active.reorder", ...input, expectedPosition }]);
        } else {
          expect(Exit.isFailure(result)).toBe(true);
          expect(commands).toEqual([]);
          yield* reorderActiveThread(input).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          );
          expect(commands).toEqual([{ type: "thread.active.reorder", ...input }]);
        }
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("resolves run ordinal zero to the persisted thread-start checkpoint", () =>
    Effect.gen(function* () {
      const scopeId = CheckpointScopeId.make("checkpoint-scope-root");
      const repositoryScopeId = CheckpointScopeId.make("checkpoint-scope-repository");
      const checkpointId = CheckpointId.make("checkpoint-thread-start");
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        checkpoints: [
          {
            id: checkpointId,
            threadId: v2ThreadId,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/thread-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
          // A tracked repository's first baseline, recorded after the thread's own.
          {
            id: CheckpointId.make("checkpoint-repository-start"),
            threadId: v2ThreadId,
            scopeId: repositoryScopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/repository-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
        ],
        checkpointScopes: [
          {
            id: repositoryScopeId,
            threadId: v2ThreadId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentScopeId: scopeId,
            providerThreadId: null,
            kind: "manual",
            ordinalWithinParent: 1,
            advancesAppRunCount: false,
            cwd: "/workspace/api",
            label: "api",
            repositoryPath: "/workspace/api",
            createdAt: v2Now,
          },
        ],
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* revertThreadCheckpoint({
        commandId: CommandId.make("rollback-thread-start"),
        threadId: v2ThreadId,
        turnCount: 0,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        {
          type: "checkpoint.rollback",
          commandId: "rollback-thread-start",
          threadId: v2ThreadId,
          scopeId,
          checkpointId,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("preserves an existing worktree and branch during first-message launch", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({ commands: [], projects: [], launches });

      yield* startThreadTurn({
        commandId: CommandId.make("launch-existing-worktree"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-existing-worktree"),
          role: "user",
          text: "Continue here",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        titleSeed: "Continue here",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("project-1"),
            title: "Thread",
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/workspace/project-worktrees/feature",
            createdAt: "2026-06-20T00:00:00.000Z",
            group: { id: "group-1", name: "Launch" },
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(launches[0]).toMatchObject({
        threadId: v2ThreadId,
        title: "Continue here",
        generateTitle: true,
        // A group draft's thread starts in its group.
        group: { id: "group-1", name: "Launch" },
        workspaceStrategy: {
          type: "existing_worktree",
          worktreePath: "/workspace/project-worktrees/feature",
          branch: "feature",
        },
      });
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("sends title seed and delivery intent without fetching the full projection", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projectionRequests,
        advertiseServerResolvedCommandContext: true,
      });

      for (const [mode, expectedType] of [
        ["start", "start_immediately"],
        ["queue", "queue_after_active"],
        ["auto", "start_immediately"],
        ["steer", "start_immediately"],
        ["restart", "start_immediately"],
      ] as const) {
        yield* startThreadTurn({
          commandId: CommandId.make(`command-${mode}`),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(`message-${mode}`),
            role: "user",
            text: mode,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          titleSeed: mode,
          dispatchMode: mode,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(commands.at(-1)).toMatchObject({
          type: "message.dispatch",
          titleSeed: mode,
          dispatchMode: { type: expectedType },
          ...(mode === "queue" || mode === "start" ? {} : { deliveryIntent: mode }),
        });
      }
      expect(projectionRequests).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "sends fallback text only on empty manual continuations for servers without native resume",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [] });
        const resumedRunId = RunId.make("run-interrupted");

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-empty"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-text"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-text"),
            role: "user",
            text: "Keep going",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-start-empty"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("message-start-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(commands).toEqual([
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-empty",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-text",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Keep going",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-start-empty",
            threadId: v2ThreadId,
            text: "",
            dispatchMode: { type: "start_immediately" },
          }),
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  // A dead socket reaches the caller as a protocol error, or as an interrupt when
  // the supervisor closes the session before the protocol reports the error.
  it.effect.each([
    [
      "protocol error",
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      }),
    ],
    ["session close", Effect.failCause(Cause.interrupt())],
  ] as const)("retries a message dispatch lost to a %s with the same command id", ([, loss]) =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const firstAttemptLost = yield* Deferred.make<void>();
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptLost, undefined);
            return yield* loss;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: lostClient }),
      );

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-lost-ack"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-lost-ack"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttemptLost);
      yield* Effect.yieldNow;
      expect(isUsedInBackground(supervisor.target.environmentId)).toBe(true);
      yield* SubscriptionRef.set(supervisor.session, Option.some(healthySession));
      const exit = yield* Fiber.await(sendFiber);

      expect(isUsedInBackground(supervisor.target.environmentId)).toBe(false);
      expect(commands.map((command) => [command.type, command.commandId])).toEqual([
        ["message.dispatch", "command-lost-ack"],
        ["message.dispatch", "command-lost-ack"],
      ]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops resending a message whose dispatch keeps losing the socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const dyingClient: WsRpcProtocolClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(
              supervisor.session,
              Option.some({ ...healthySession, client: dyingClient }),
            );
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: dyingClient }),
      );

      const exit = yield* startThreadTurn({
        commandId: CommandId.make("command-socket-killer"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-socket-killer"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
      );

      expect(commands.map((command) => command.commandId)).toEqual([
        "command-socket-killer",
        "command-socket-killer",
        "command-socket-killer",
      ]);
      assert(Exit.isFailure(exit));
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "RpcClientError" });
      // Callers keep the command id to resend it later rather than issuing a new command.
      expect(isLostTransportCause(exit.cause)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["pending", "completed"] as const)(
    "a %s native steer settles before its dispatch reply arrives",
    (status) =>
      Effect.gen(function* () {
        const supervisor = yield* makeSupervisor({
          commands: [],
          projects: [],
          advertiseServerResolvedCommandContext: true,
        });
        const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        const sent = yield* Deferred.make<void>();
        const client = {
          ...session.client,
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
            Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(supervisor.session, Option.some({ ...session, client }));

        const { item } = v2MessageRow("first", 2);
        assert(item.type === "user_message");
        const steer = {
          ...item,
          inputIntent: "steer" as const,
          runId: RunId.make("active"),
          providerTurnId: ProviderTurnId.make("turn"),
        };
        const update = (sequence: number, change: Partial<typeof item>) => ({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          sequence,
          status: "live" as const,
          data: Option.some({ ...v2Projection, turnItems: [{ ...steer, ...change }] }),
        });
        const updates = Stream.make(
          update(1, { status: "cancelled" }),
          update(2, { messageId: MessageId.make("unrelated") }),
          update(3, { providerTurnId: null }),
          update(4, { status, completedAt: status === "pending" ? null : v2Now }),
        );
        const send = yield* startThreadTurn({
          threadId: v2ThreadId,
          message: { messageId: item.messageId, role: "user", text: item.text, attachments: [] },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "steer",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            EnvironmentThreads,
            EnvironmentThreads.of({
              changes: () => updates,
              loadEarlier: () => Effect.die("unused"),
              saveLatestPage: () => Effect.void,
              forget: () => Effect.void,
              reconcilePendingWork: () => Effect.void,
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(sent);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(send)).toEqual({ sequence: 4 });
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("fails a message dispatch the host never answers on a live socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const silentClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.sync(() => commands.push(command)).pipe(Effect.andThen(Effect.never)),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: silentClient }),
      );

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-unanswered"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-unanswered"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");

      expect(sendFiber.pollUnsafe()).toBeDefined();
      const error = yield* Fiber.join(sendFiber);
      expect(error._tag).toBe("EnvironmentRpcUnavailableError");
      expect(isAtomCommandOutcomeUnknown(AsyncResult.fail(error))).toBe(true);
      yield* SubscriptionRef.set(supervisor.session, Option.some(healthySession));
      const confirmed = yield* confirmSideChatTurn({
        threadId: v2ThreadId,
        messageId: MessageId.make("message-unanswered"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(confirmed).toBe(false);
      expect(commands.map((command) => command.commandId)).toEqual(["command-unanswered"]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("holds a lost message through reconnect backoff until disconnect", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      const send = (resendAfterSocketLoss: boolean) =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(
            supervisor.session,
            Option.some({ ...healthySession, client: lostClient }),
          );
          return yield* startThreadTurn({
            commandId: CommandId.make(`command-host-gone-${resendAfterSocketLoss}`),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make(`message-host-gone-${resendAfterSocketLoss}`),
              role: "user",
              text: "hello",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            resendAfterSocketLoss,
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
            Effect.forkChild,
          );
        });

      const optedOut = yield* send(false);
      expect((yield* Fiber.join(optedOut))._tag).toBe("RpcClientError");

      const waiting = yield* send(true);
      yield* SubscriptionRef.set(supervisor.state, {
        ...CONNECTED_STATE,
        phase: "backoff" as const,
      });
      yield* TestClock.adjust("2 minutes");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* SubscriptionRef.set(supervisor.state, AVAILABLE_CONNECTION_STATE);
      expect((yield* Fiber.join(waiting))._tag).toBe("RpcClientError");
      expect(commands.map((command) => command.commandId)).toEqual([
        "command-host-gone-false",
        "command-host-gone-true",
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  // The registry closes the supervisor's scope when it replaces or removes an environment.
  it.effect("settles a lost message when its supervisor closes during the reconnect", () =>
    Effect.gen(function* () {
      const fake = yield* makeSupervisor({ commands: [], projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(fake.session));
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      const lostSession: RpcSession.RpcSession = {
        ...healthySession,
        subscribeServerConfig: () => Stream.never,
        closed: Deferred.await(closed),
        client: {
          ...healthySession.client,
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
            Deferred.fail(
              closed,
              new ConnectionTransientError({ reason: "transport", detail: "socket closed" }),
            ).pipe(
              Effect.andThen(
                new RpcClientError.RpcClientError({
                  reason: new RpcClientError.RpcClientDefect({
                    message: "socket closed",
                    cause: new Error("socket closed"),
                  }),
                }),
              ),
            ),
        } as unknown as WsRpcProtocolClient,
      };
      const reconnecting = yield* Deferred.make<void>();
      let connects = 0;
      const scope = yield* Scope.make();
      const supervisor = yield* EnvironmentSupervisor.make(
        { target: TARGET, profile: Option.none(), enabled: true },
        { initiallyDesired: true },
      ).pipe(
        Scope.provide(scope),
        Effect.provide([
          Layer.succeed(ConnectionDriver.ConnectionDriver, {
            connect: () =>
              Effect.suspend(() => {
                connects += 1;
                return connects === 1
                  ? Effect.succeed({
                      session: lostSession,
                      prepared: { target: TARGET } as PreparedConnection,
                      refusedRouteIds: [],
                    })
                  : Deferred.succeed(reconnecting, undefined).pipe(Effect.andThen(Effect.never));
              }),
            preflight: () => Effect.succeed("ready"),
            checkHost: () => Effect.succeed("answered"),
          }),
          Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
          ConnectionWakeups.layer({ changes: Stream.never }),
        ]),
      );
      yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.filter(Option.isSome),
        Stream.runHead,
      );

      const send = yield* startThreadTurn({
        commandId: CommandId.make("command-supervisor-closed"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-supervisor-closed"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(reconnecting);
      expect(send.pollUnsafe()).toBeUndefined();

      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("2 minutes");
      expect(send.pollUnsafe()).toBeDefined();
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("holds a message sent between two sessions for the next one, then gives it back", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const left: string[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const nextSession = yield* SubscriptionRef.get(supervisor.session);
      const send = (name: string) =>
        startThreadTurn({
          commandId: CommandId.make(name),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(name),
            role: "user",
            text: "hello",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          waitForSession: true,
          onSent: () => left.push(name),
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );

      yield* SubscriptionRef.set(supervisor.session, Option.none());
      const held = yield* send("held");
      yield* TestClock.adjust("10 seconds");
      expect(held.pollUnsafe()).toBeUndefined();
      expect(left).toEqual([]);
      yield* SubscriptionRef.set(supervisor.session, nextSession);
      expect(Exit.isSuccess(yield* Fiber.join(held))).toBe(true);

      yield* SubscriptionRef.set(supervisor.session, Option.none());
      const returned = yield* send("returned");
      yield* TestClock.adjust("15 seconds");
      const exit = yield* Fiber.join(returned);
      assert(Exit.isFailure(exit));
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
      expect(left).toEqual(["held"]);
      expect(commands.map((command) => command.commandId)).toEqual(["held"]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  const turnSends = [
    {
      name: "new thread's first message",
      method: ORCHESTRATION_V2_WS_METHODS.launchThread,
      send: (commandId: CommandId) =>
        startThreadTurn({
          commandId,
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(commandId),
            role: "user",
            text: "hi",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: ProjectId.make("project-1"),
              title: "Thread",
              modelSelection: v2Projection.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-06-20T00:00:00.000Z",
            },
          },
        }),
    },
    {
      name: "queued message sent now",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        resumeThreadQueue({ commandId, threadId: v2ThreadId, runId: RunId.make("queued") }),
    },
    {
      name: "side chat fork",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        forkSideChat({
          commandId,
          sourceThreadId: v2ThreadId,
          targetThreadId: ThreadId.make("side-chat"),
        }),
    },
    {
      name: "queued message steered",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        promoteQueuedRun({
          commandId,
          threadId: v2ThreadId,
          queuedRunId: RunId.make("queued"),
          targetRunId: RunId.make("running"),
        }),
    },
  ] as const;

  type TurnSend = (typeof turnSends)[number];
  type TurnSendEffect = ReturnType<TurnSend["send"]>;

  const sendFailingFirstAttempt = Effect.fn("TestEnvironmentCommands.sendFailingFirstAttempt")(
    function* (turnSend: TurnSend, failure: Effect.Effect<never, Refused>) {
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        launches: [],
        advertiseQueuedRunStart: true,
      });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const attempts: string[] = [];
      const firstAttemptFailed = yield* Deferred.make<void>();
      const healthyMethod = (
        healthySession.client as unknown as Record<
          string,
          (input: unknown) => Effect.Effect<unknown>
        >
      )[turnSend.method]!;
      const failingClient = {
        ...healthySession.client,
        [turnSend.method]: (input: { readonly commandId: CommandId }) =>
          Effect.gen(function* () {
            attempts.push(input.commandId);
            if (attempts.length > 1) return yield* healthyMethod(input);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptFailed, undefined);
            return yield* failure;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      const send: Effect.Effect<
        Effect.Success<TurnSendEffect>,
        Effect.Error<TurnSendEffect>,
        Effect.Services<TurnSendEffect>
      > = turnSend.send(CommandId.make("command-turn-send"));
      const sendFiber = yield* send.pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttemptFailed);
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      return { exit: yield* Fiber.await(sendFiber), attempts };
    },
  );

  it.effect.each(turnSends)("resends a $name lost to a session close", (turnSend) =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSend,
        Effect.failCause(Cause.interrupt()),
      );

      expect(attempts).toEqual(["command-turn-send", "command-turn-send"]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("doesn't resend a new thread's first message the server refused", () =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSends[0],
        Effect.fail(new Refused()),
      );

      expect(attempts).toEqual(["command-turn-send"]);
      assert(Exit.isFailure(exit));
      expect(isLostTransportCause(exit.cause)).toBe(false);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("Stop with no run left ends the thread's pull request watches", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: "2026-10-05T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const watch = {
        startedAt: "2026-10-05T00:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-10-05T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        thread: {
          ...v2Projection.thread,
          pullRequests: [
            { ...link, number: 7, watch },
            { ...link, number: 8 },
            { ...link, number: 9, source: "stack-dismissed", watch },
          ],
        },
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(commands).toEqual([
        {
          type: "thread.pull-request.watch",
          commandId: expect.any(String),
          threadId: v2ThreadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 7,
          watching: false,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["waiting", "completed", "rolled_back"] as const)(
    "dispatches Stop for %s runs with background commands except rollback",
    (status) =>
      Effect.gen(function* () {
        const waitingRunId = RunId.make("run-waiting");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          runs: [
            {
              id: waitingRunId,
              threadId: v2ThreadId,
              ordinal: 1,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-waiting"),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("background-command"),
              threadId: v2ThreadId,
              runId: waitingRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: v2Now,
              completedAt: null,
              updatedAt: v2Now,
              type: "command_execution",
              input: "vp run dev",
            },
          ],
        };
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

        const result = yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );

        expect(result).toEqual({ sequence: status === "rolled_back" ? 0 : 1 });
        expect(commands).toEqual(
          status === "rolled_back"
            ? []
            : [
                {
                  type: "run.interrupt",
                  commandId: expect.any(String),
                  threadId: v2ThreadId,
                  runId: waitingRunId,
                  holdQueue: true,
                },
              ],
        );
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "a native subagent stop targets its owning run rather than holding the parent queue",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("native-subagent");
        const runId = RunId.make("settled-owner-run");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "provider_native",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                providerThreadId: null,
                childThreadId: ThreadId.make("native-child-thread"),
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("native-stop"),
          threadId: v2ThreadId,
          subagentId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: "native-stop",
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "an app-owned subagent stop asks the parent to clear an orphan, then stops the child",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("app-owned-subagent");
        const runId = RunId.make("parent-run");
        const childThreadId = ThreadId.make("app-owned-child-thread");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseThreadStop: true,
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("lineage-stop"),
          threadId: v2ThreadId,
          subagentId,
          // A parent run must not be interrupted on the child thread.
          runId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: expect.any(String),
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
          { type: "thread.stop", commandId: "lineage-stop", threadId: childThreadId },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops a thread without relying on background work in the history window", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projectionRequests,
        advertiseThreadStop: true,
      });

      const result = yield* interruptThreadTurn({
        commandId: CommandId.make("stop-outside-history-window"),
        threadId: v2ThreadId,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(result).toEqual({ sequence: 1 });
      expect(projectionRequests).toEqual([]);
      expect(commands).toEqual([
        {
          type: "thread.stop",
          commandId: "stop-outside-history-window",
          threadId: v2ThreadId,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "uses targeted projection field reads for stop, interrupt, revert, and worktree launch",
    () =>
      Effect.gen(function* () {
        const sessionId = ProviderSessionId.make("session-1");
        const subagentId = NodeId.make("subagent-targeted");
        const scopeId = CheckpointScopeId.make("scope-targeted");
        const checkpointId = CheckpointId.make("checkpoint-targeted");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          providerSessions: [
            {
              id: sessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: v2Projection.thread.providerInstanceId,
              status: "ready",
              cwd: "/workspace/project",
              model: "gpt-5.4",
              capabilities: {
                sessions: {
                  supportsMultipleProviderThreadsPerSession: false,
                  supportsModelSwitchInSession: false,
                  supportsProviderSwitchingViaHandoff: false,
                  supportsRuntimeModeSwitchInSession: false,
                  pendingRequestsSurviveRestart: false,
                },
                threads: {
                  canCreateEmptyThread: false,
                  canReadThreadSnapshot: false,
                  canRollbackThread: false,
                  canForkThread: false,
                  canForkFromTurn: false,
                  canForkFromSubagentThread: false,
                  exposesNativeThreadId: false,
                },
                turns: {
                  exposesNativeTurnId: false,
                  emitsTurnStarted: false,
                  emitsTurnCompleted: false,
                  supportsInterrupt: false,
                  supportsActiveSteering: false,
                  supportsSteeringByInterruptRestart: false,
                  supportsQueuedMessages: false,
                  terminalStatusQuality: "none",
                },
                streaming: {
                  streamsAssistantText: false,
                  streamsReasoning: false,
                  streamsToolOutput: false,
                  streamsPlanText: false,
                  emitsMessageCompleted: false,
                },
                tools: {
                  exposesToolItemIds: false,
                  emitsToolStarted: false,
                  emitsToolCompleted: false,
                  emitsToolOutput: false,
                  supportsMcpTools: false,
                  supportsDynamicToolCallbacks: false,
                },
                approvals: {
                  supportsCommandApproval: false,
                  supportsFileReadApproval: false,
                  supportsFileChangeApproval: false,
                  supportsApplyPatchApproval: false,
                  approvalsHaveNativeRequestIds: false,
                  approvalCallbacksAreLiveOnly: false,
                  approvalsCanOriginateFromSubagents: false,
                },
                planning: {
                  emitsPlanUpdated: false,
                  emitsTodoList: false,
                  emitsProposedPlan: false,
                  supportsStructuredQuestions: false,
                  planDeltasHaveItemIds: false,
                },
                subagents: {
                  supportsSubagents: false,
                  exposesSubagentThreadIds: false,
                  emitsSubagentLifecycle: false,
                  canWaitForSubagents: false,
                  canCloseSubagents: false,
                  canForkSubagentThread: false,
                },
                context: {
                  acceptsSystemContext: false,
                  acceptsDeveloperContext: false,
                  acceptsSyntheticUserContext: false,
                  canGenerateSummaries: false,
                  canConsumeHandoffSummaries: false,
                  supportsDeltaHandoff: false,
                  supportsFullThreadHandoff: false,
                  maxRecommendedHandoffChars: null,
                },
                checkpointing: {
                  appCanCheckpointFilesystem: false,
                  supportsNestedCheckpointScopes: false,
                  providerCanRollbackConversation: false,
                  providerRollbackReturnsSnapshot: false,
                  providerCanReadConversationSnapshot: false,
                },
                identity: {
                  nativeThreadIds: "none",
                  nativeTurnIds: "none",
                  nativeItemIds: "none",
                  nativeRequestIds: "none",
                },
                runtimePolicy: { enforcement: "client-boundary" },
              },
              extensionStatuses: [],
              createdAt: v2Now,
              updatedAt: v2Now,
              lastError: null,
            },
          ],
          subagents: [
            {
              id: subagentId,
              threadId: v2ThreadId,
              runId: RunId.make("subagent-run"),
              parentNodeId: NodeId.make("owner-node"),
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Inspect",
              title: null,
              model: null,
              result: null,
              status: "running",
              startedAt: v2Now,
              completedAt: null,
              updatedAt: v2Now,
            },
          ],
          checkpoints: [
            {
              id: checkpointId,
              threadId: v2ThreadId,
              scopeId,
              runId: null,
              nodeId: NodeId.make("node-run-1"),
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make("refs/t3/start"),
              status: "ready",
              files: [],
              capturedAt: v2Now,
            },
          ],
        };
        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const projectionInputs: OrchestrationV2GetThreadProjectionInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          launches,
          projection,
          projectionInputs,
        });

        yield* stopThreadSession({
          commandId: CommandId.make("stop-session"),
          threadId: v2ThreadId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* interruptThreadTurn({
          commandId: CommandId.make("stop-subagent"),
          threadId: v2ThreadId,
          subagentId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* interruptThreadTurn({
          commandId: CommandId.make("stop-legacy"),
          threadId: v2ThreadId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* revertThreadCheckpoint({
          commandId: CommandId.make("revert-ordinal"),
          threadId: v2ThreadId,
          turnCount: 0,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("launch-worktree-cached"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-cached"),
            role: "user",
            text: "Start in worktree",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            existingThread: {
              projectId: v2Projection.thread.projectId,
              title: v2Projection.thread.title,
            },
            prepareWorktree: {
              projectCwd: "/workspace/project",
              baseBranch: "main",
            },
          },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("launch-worktree-fallback"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-fallback"),
            role: "user",
            text: "Start in worktree",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            prepareWorktree: {
              projectCwd: "/workspace/project",
              baseBranch: "main",
            },
          },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(projectionInputs).toEqual(
          [
            { fields: ["providerSessions"] },
            { fields: ["subagents"], subagentId },
            { fields: ["runs", "providerThreads", "turnItems"] },
            { fields: ["checkpoints", "checkpointScopes"], omitCheckpointFiles: true },
            { fields: [] },
          ].map((options) => ({
            threadId: v2ThreadId,
            acceptPrunedOffWindowMessages: true,
            ...options,
          })),
        );
        expect(launches).toHaveLength(2);
        expect(launches[0]?.reuseExistingThread).toBe(true);
        expect(launches[1]?.reuseExistingThread).toBe(true);
      }).pipe(Effect.provide(layerTestRandom)),
  );
});

it.effect.each([true, false, undefined] as const)(
  "negotiates queued tool eligibility only with capability %s",
  (capability) =>
    Effect.gen(function* () {
      for (const serverResolution of [true, false]) {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseServerResolvedCommandContext: serverResolution,
          ...(capability === undefined ? {} : { advertiseQueuedToolBoundaryDelivery: capability }),
        });
        for (const mode of ["queue", "auto", "start", "steer", "restart"] as const) {
          yield* startThreadTurn({
            commandId: CommandId.make(`policy-${mode}`),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make(`message-${mode}`),
              role: "user",
              text: "Owner follow-up",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode: mode,
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
          const command = commands.at(-1)!;
          if (capability === true && (mode === "queue" || mode === "auto"))
            expect(command).toHaveProperty("queuedToolBoundaryEligible", true);
          else expect(command).not.toHaveProperty("queuedToolBoundaryEligible");
        }
        for (const source of ["mcp", "provider", "server"] as const) {
          yield* startThreadTurn({
            commandId: CommandId.make(`policy-source-${source}`),
            threadId: v2ThreadId,
            creationSource: source,
            message: {
              messageId: MessageId.make(`source-${source}`),
              role: "user",
              text: "Special delivery",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode: "queue",
            allowQueuedToolBoundaryDelivery: true,
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
          expect(commands.at(-1)).not.toHaveProperty("queuedToolBoundaryEligible");
        }
      }
    }).pipe(Effect.provide(layerTestCrypto)),
);

it.effect.each([true, false])(
  "opts out of queued tool-boundary delivery during an active run with server resolution %s",
  (serverResolution) =>
    Effect.gen(function* () {
      const providerThreadId = ProviderThreadId.make("active-provider-thread");
      const providerSessionId = ProviderSessionId.make("active-session");
      const activeRunId = RunId.make("active-root-run");
      const providerSession: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: v2Projection.thread.providerInstanceId,
        status: "running",
        cwd: "/workspace/project",
        model: v2Projection.thread.modelSelection.model,
        // The command only reads turn capabilities from this RPC fixture.
        capabilities: {
          turns: {
            supportsActiveSteering: true,
            supportsQueuedMessages: true,
            supportsSteeringByInterruptRestart: true,
          },
        } as OrchestrationV2ProviderSession["capabilities"],
        createdAt: v2Now,
        updatedAt: v2Now,
        lastError: null,
      };
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        thread: { ...v2Projection.thread, activeProviderThreadId: providerThreadId },
        runs: [
          {
            id: activeRunId,
            threadId: v2ThreadId,
            ordinal: 1,
            providerInstanceId: v2Projection.thread.providerInstanceId,
            modelSelection: v2Projection.thread.modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("active-user-message"),
            rootNodeId: NodeId.make("active-root-node"),
            activeAttemptId: null,
            status: "running",
            requestedAt: v2Now,
            startedAt: v2Now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
        providerThreads: [
          {
            id: providerThreadId,
            driver: providerSession.driver,
            providerInstanceId: providerSession.providerInstanceId,
            providerSessionId,
            appThreadId: v2ThreadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: v2Now,
            updatedAt: v2Now,
          },
        ],
        providerSessions: [providerSession],
      };
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projection,
        projectionRequests,
        advertiseServerResolvedCommandContext: serverResolution,
        advertiseQueuedToolBoundaryDelivery: true,
      });
      for (const creationSource of [undefined, "mobile"] as const) {
        for (const allow of [undefined, false, true] as const) {
          const commandId = CommandId.make(`reply-${creationSource}-${allow}`);
          const messageId = MessageId.make(`message-${creationSource}-${allow}`);
          yield* startThreadTurn({
            commandId,
            threadId: v2ThreadId,
            ...(creationSource === undefined ? {} : { creationSource }),
            message: { messageId, role: "user", text: "Queued reply", attachments: [] },
            modelSelection: projection.thread.modelSelection,
            runtimeMode: projection.thread.runtimeMode,
            interactionMode: projection.thread.interactionMode,
            dispatchMode: "queue",
            ...(allow === undefined ? {} : { allowQueuedToolBoundaryDelivery: allow }),
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
          const command = commands.at(-1)!;
          expect(command).toMatchObject({
            type: "message.dispatch",
            commandId,
            messageId,
            threadId: v2ThreadId,
            createdBy: "user",
            creationSource: creationSource ?? "web",
            modelSelection: projection.thread.modelSelection,
            dispatchMode: { type: "queue_after_active" },
          });
          expect(command).not.toHaveProperty("deliveryIntent");
          expect(command).not.toHaveProperty("allowQueuedToolBoundaryDelivery");
          if (allow === false) expect(command).not.toHaveProperty("queuedToolBoundaryEligible");
          else expect(command).toHaveProperty("queuedToolBoundaryEligible", true);
        }
      }
      expect(commands).toHaveLength(6);
      expect(projectionRequests).toHaveLength(serverResolution ? 0 : 6);
    }).pipe(Effect.provide(layerTestCrypto)),
);

const automaticWorktreeTurn = {
  commandId: CommandId.make("captured-command"),
  threadId: ThreadId.make("captured-thread"),
  message: {
    messageId: MessageId.make("captured-message"),
    role: "user" as const,
    text: "Start the task",
    attachments: [],
  },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  bootstrap: {
    createThread: {
      projectId: ProjectId.make("captured-project"),
      title: "Captured draft",
      modelSelection: v2Projection.thread.modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      createdAt: DateTime.formatIso(v2Now),
    },
    prepareWorktree: {
      projectCwd: "/workspace/project",
      branch: "t3/captured-branch",
      startFromOrigin: true,
    },
    runSetupScript: true,
  },
};

const automaticWorktreeLaunch = {
  commandId: automaticWorktreeTurn.commandId,
  creationSource: "web" as const,
  threadId: automaticWorktreeTurn.threadId,
  projectId: automaticWorktreeTurn.bootstrap.createThread.projectId,
  title: automaticWorktreeTurn.bootstrap.createThread.title,
  generateTitle: false,
  modelSelection: automaticWorktreeTurn.bootstrap.createThread.modelSelection,
  runtimeMode: automaticWorktreeTurn.runtimeMode,
  interactionMode: automaticWorktreeTurn.interactionMode,
  workspaceStrategy: {
    type: "worktree" as const,
    branch: automaticWorktreeTurn.bootstrap.prepareWorktree.branch,
    startFromOrigin: true,
  },
  initialMessage: {
    messageId: automaticWorktreeTurn.message.messageId,
    text: automaticWorktreeTurn.message.text,
    attachments: [],
  },
};

const refsResult = (refs: VcsListRefsResult["refs"], isRepo = true): VcsListRefsResult => ({
  refs,
  isRepo,
  hasPrimaryRemote: refs.some((ref) => ref.isRemote === true),
  nextCursor: null,
  totalCount: refs.length,
});

const withBaseRef = (baseRef: string) => ({
  ...automaticWorktreeLaunch,
  workspaceStrategy: { ...automaticWorktreeLaunch.workspaceStrategy, baseRef },
});

describe("automatic account launches", () => {
  const turn = {
    ...automaticWorktreeTurn,
    accountRouting: { mode: "auto" } as const,
    serverSupportsAccountAutoRouting: true,
    serverResolvesWorktreeBase: true,
  };

  it.effect("submits the intent and concrete model together on a capable connection", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        launches,
        advertiseAccountAutoRouting: true,
        advertiseWorktreeAuto: true,
      });

      yield* startThreadTurn(turn).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(launches).toEqual([{ ...automaticWorktreeLaunch, accountRouting: { mode: "auto" } }]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("refuses unsupported or non-creation intent before processing attachments", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        launches,
        persistAttachments: () => Effect.die("Unexpected attachment upload"),
      });
      const message = {
        ...turn.message,
        attachments: [
          {
            type: "image" as const,
            name: "draft.png",
            mimeType: "image/png",
            sizeBytes: 1,
            dataUrl: "data:image/png;base64,AA==",
          },
        ],
      };
      const { bootstrap: _create, ...followUp } = turn;

      for (const input of [
        { ...turn, message, serverSupportsAccountAutoRouting: false },
        { ...followUp, message },
      ]) {
        const outcome = yield* Effect.result(
          startThreadTurn(input).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          ),
        );
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "OrchestrationDispatchCommandError" },
        });
      }
      expect(launches).toEqual([]);
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect.each([null, "/existing"])(
    "preserves Auto on older Auto sessions for checkout %s",
    (worktreePath) =>
      Effect.gen(function* () {
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands: [],
          projects: [],
          launches,
          advertiseAccountAutoRouting: true,
        });
        const createThread = { ...turn.bootstrap.createThread, worktreePath, branch: "feature" };
        yield* startThreadTurn({ ...turn, bootstrap: { createThread } }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(launches).toMatchObject([
          {
            accountRouting: { mode: "auto" },
            workspaceStrategy:
              worktreePath === null
                ? { type: "root" }
                : { type: "existing_worktree", worktreePath },
          },
        ]);
      }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect.each([{}, { advertiseAccountAutoRouting: true }])(
    "blocks a prepared worktree launch after reconnecting to an older server %j",
    (capabilities) =>
      Effect.gen(function* () {
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands: [],
          projects: [],
          launches,
          advertiseAccountAutoRouting: true,
          advertiseWorktreeAuto: true,
        });
        const prepared = yield* prepareThreadTurn(turn).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        const legacy = yield* makeSupervisor({
          commands: [],
          projects: [],
          launches,
          ...capabilities,
        });
        yield* SubscriptionRef.set(supervisor.session, yield* SubscriptionRef.get(legacy.session));

        const outcome = yield* Effect.result(
          dispatchPreparedThreadTurn(prepared).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          ),
        );
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "AccountAutoRoutingSessionError" },
        });
        expect(launches).toEqual([]);
      }).pipe(Effect.provide(layerTestCrypto)),
  );
});

describe("prepared thread turns", () => {
  it.effect.each([false, true])(
    "retries identical wire bytes after input, projection, defaults and capabilities change (launch=%s)",
    (launch) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const projectionRequests: ThreadId[] = [];
        const projection = {
          ...v2Projection,
          thread: {
            ...v2Projection.thread,
            modelSelection: { ...v2Projection.thread.modelSelection },
          },
          messages: [],
          runs: [
            {
              id: RunId.make("captured-active-run"),
              threadId: v2ThreadId,
              ordinal: 1,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("active-message"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running" as const,
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        };
        const uploadStarted = yield* Deferred.make<void>();
        const uploadReply = yield* Deferred.make<void>();
        let uploads = 0;
        let refLookups = 0;
        const persisted = {
          type: "image" as const,
          id: ChatAttachmentId.make("persisted-image"),
          name: "original.png",
          mimeType: "image/png",
          sizeBytes: 1,
        };
        const supervisor = yield* makeSupervisor({
          commands,
          launches,
          projects: [],
          projection,
          projectionRequests,
          advertiseServerResolvedCommandContext: false,
          advertiseQueuedToolBoundaryDelivery: true,
          onDispatch: () =>
            Effect.fail(
              new OrchestrationDispatchCommandError({ message: "Response lost after issuance" }),
            ),
          onLaunch: () =>
            Effect.fail(
              new OrchestrationDispatchCommandError({ message: "Response lost after issuance" }),
            ),
          persistAttachments: () =>
            Effect.gen(function* () {
              uploads++;
              yield* Deferred.succeed(uploadStarted, undefined);
              yield* Deferred.await(uploadReply);
              return { attachments: [persisted] };
            }),
          listRefs: () =>
            Effect.sync(() => {
              refLookups++;
              return refsResult([
                { name: "original-base", current: true, isDefault: true, worktreePath: null },
              ]);
            }),
        });
        const input = {
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("captured-message"),
            role: "user" as const,
            text: "original text",
            attachments: [
              {
                type: "image" as const,
                name: "original.png",
                mimeType: "image/png",
                sizeBytes: 1,
                dataUrl: "data:image/png;base64,AA==",
              },
            ],
          },
          ...(launch ? {} : { titleSeed: "original title" }),
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          dispatchMode: "steer" as const,
          ...(launch
            ? {
                bootstrap: {
                  prepareWorktree: { projectCwd: "/original", branch: "original-branch" },
                },
              }
            : {}),
        };
        const preparation = yield* prepareThreadTurn(input).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* Deferred.await(uploadStarted);
        input.message.text = "changed during upload";
        input.message.attachments[0]!.name = "changed.png";
        yield* Deferred.succeed(uploadReply, undefined);
        const prepared = yield* Fiber.join(preparation);
        const originalBytes = JSON.stringify(prepared.payload);
        expect(commands).toEqual([]);
        expect(launches).toEqual([]);
        expect(Object.isFrozen(prepared.payload)).toBe(true);
        if (prepared.method === ORCHESTRATION_V2_WS_METHODS.launchThread) {
          expect(prepared.payload.initialMessage.text).toBe("original text");
          expect(prepared.payload.title).toBe(projection.thread.title);
          expect(prepared.payload.modelSelection).toEqual(projection.thread.modelSelection);
          expect(prepared.payload.workspaceStrategy).toMatchObject({ baseRef: "original-base" });
          expect(Object.isFrozen(prepared.payload.initialMessage.attachments[0])).toBe(true);
        } else {
          expect(prepared.payload.text).toBe("original text");
          expect(prepared.payload.dispatchMode).toEqual({
            type: "steer_active",
            targetRunId: RunId.make("captured-active-run"),
          });
          expect(Object.isFrozen(prepared.payload.attachments[0])).toBe(true);
        }
        const first = yield* dispatchPreparedThreadTurn(prepared).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );
        expect(first._tag).toBe("Failure");
        projection.thread.title = "changed projected title";
        projection.thread.modelSelection.model = "changed-default-model";
        projection.runs[0]!.id = RunId.make("different-active-run");
        input.titleSeed = "changed title";
        if (input.bootstrap) input.bootstrap.prepareWorktree.branch = "different-branch";
        persisted.name = "changed-server-attachment.png";
        const replacement = yield* makeSupervisor({
          commands,
          launches,
          projects: [],
          projection,
          projectionRequests,
        });
        yield* SubscriptionRef.set(
          supervisor.session,
          yield* SubscriptionRef.get(replacement.session),
        );
        yield* dispatchPreparedThreadTurn(prepared).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        const attempts = launch ? launches : commands;
        expect(attempts).toHaveLength(2);
        expect(attempts.map((payload) => JSON.stringify(payload))).toEqual([
          originalBytes,
          originalBytes,
        ]);
        expect(uploads).toBe(1);
        expect(refLookups).toBe(launch ? 1 : 0);
        expect(projectionRequests).toEqual([v2ThreadId]);
      }).pipe(Effect.provide(layerTestCrypto), Effect.scoped),
  );
});

describe("v2 worktree start compatibility", () => {
  it.effect("waits for one unfiltered default-ref lookup before launching on older servers", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const lookups: VcsListRefsInput[] = [];
      const firstOperation = yield* Deferred.make<"refs" | "launch">();
      const refs = yield* Deferred.make<VcsListRefsResult>();
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        launches,
        onLaunch: () => Deferred.succeed(firstOperation, "launch").pipe(Effect.asVoid),
        listRefs: (input) =>
          Effect.gen(function* () {
            lookups.push(input);
            yield* Deferred.succeed(firstOperation, "refs");
            return yield* Deferred.await(refs);
          }),
      });
      const start = yield* startThreadTurn(automaticWorktreeTurn).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      expect(yield* Deferred.await(firstOperation)).toBe("refs");
      expect(lookups).toEqual([{ cwd: "/workspace/project", limit: 100 }]);
      expect(launches).toEqual([]);
      yield* Deferred.succeed(
        refs,
        refsResult([
          { name: "feature/current", current: true, isDefault: false, worktreePath: null },
          {
            name: "origin/develop",
            current: false,
            isDefault: true,
            isRemote: true,
            worktreePath: null,
          },
        ]),
      );
      expect(yield* Fiber.join(start)).toMatchObject({ threadId: automaticWorktreeTurn.threadId });
      expect(launches).toEqual([withBaseRef("origin/develop")]);
      expect(commands).toEqual([]);
      expect(automaticWorktreeTurn.bootstrap.prepareWorktree).not.toHaveProperty("baseBranch");
    }).pipe(Effect.provide(layerTestCrypto), Effect.scoped),
  );

  it.effect("passes automatic intent directly to capable servers without the client hint", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const lookups: VcsListRefsInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        launches,
        listRefs: (input) =>
          Effect.sync(() => {
            lookups.push(input);
            return refsResult([]);
          }),
      });
      yield* startThreadTurn({ ...automaticWorktreeTurn, serverResolvesWorktreeBase: true }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      expect(lookups).toEqual([]);
      expect(launches).toEqual([automaticWorktreeLaunch]);
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("keeps the freshest-default request intact without an extra refs lookup", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        launches,
        listRefs: () => Effect.die("freshness selects the default on the environment server"),
      });
      yield* startThreadTurn({
        ...automaticWorktreeTurn,
        bootstrap: {
          ...automaticWorktreeTurn.bootstrap,
          prepareWorktree: {
            ...automaticWorktreeTurn.bootstrap.prepareWorktree,
            baseFreshness: "fetch-now",
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(launches).toEqual([
        {
          ...automaticWorktreeLaunch,
          workspaceStrategy: {
            ...automaticWorktreeLaunch.workspaceStrategy,
            baseFreshness: "fetch-now",
          },
        },
      ]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect(
    "keeps independent command and thread identities for automatic multi-model launches",
    () =>
      Effect.gen(function* () {
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const lookups: VcsListRefsInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands: [],
          projects: [],
          launches,
          listRefs: (input) =>
            Effect.sync(() => {
              lookups.push(input);
              return refsResult([]);
            }),
        });
        for (const suffix of ["one", "two"]) {
          yield* startThreadTurn({
            ...automaticWorktreeTurn,
            commandId: CommandId.make(`multi-model-command-${suffix}`),
            threadId: ThreadId.make(`multi-model-thread-${suffix}`),
            serverResolvesWorktreeBase: true,
            message: {
              ...automaticWorktreeTurn.message,
              messageId: MessageId.make(`multi-model-message-${suffix}`),
            },
            bootstrap: {
              ...automaticWorktreeTurn.bootstrap,
              prepareWorktree: {
                projectCwd: "/workspace/project",
                requireWorktree: true,
                startFromOrigin: true,
              },
            },
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        }
        expect(lookups).toEqual([]);
        expect(launches).toEqual(
          ["one", "two"].map((suffix) => ({
            ...automaticWorktreeLaunch,
            commandId: CommandId.make(`multi-model-command-${suffix}`),
            threadId: ThreadId.make(`multi-model-thread-${suffix}`),
            initialMessage: {
              ...automaticWorktreeLaunch.initialMessage,
              messageId: MessageId.make(`multi-model-message-${suffix}`),
            },
            workspaceStrategy: { type: "worktree", startFromOrigin: true },
          })),
        );
      }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("preserves an explicit base and skips lookup for current-checkout launches", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const lookups: VcsListRefsInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        launches,
        listRefs: (input) =>
          Effect.sync(() => {
            lookups.push(input);
            return refsResult([]);
          }),
      });
      yield* startThreadTurn({
        ...automaticWorktreeTurn,
        serverResolvesWorktreeBase: false,
        bootstrap: {
          ...automaticWorktreeTurn.bootstrap,
          prepareWorktree: {
            ...automaticWorktreeTurn.bootstrap.prepareWorktree,
            baseBranch: "upstream/release",
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      yield* startThreadTurn({
        ...automaticWorktreeTurn,
        serverResolvesWorktreeBase: false,
        bootstrap: { createThread: automaticWorktreeTurn.bootstrap.createThread },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(lookups).toEqual([]);
      expect(launches).toEqual([
        withBaseRef("upstream/release"),
        { ...automaticWorktreeLaunch, workspaceStrategy: { type: "root" } },
      ]);
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("launches an empty server thread in On write with its selected source ref", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const projection = { ...v2Projection, messages: [], runs: [] };
      const supervisor = yield* makeSupervisor({ commands, launches, projects: [], projection });
      yield* startThreadTurn({
        ...automaticWorktreeTurn,
        threadId: projection.thread.id,
        bootstrap: { conversation: { baseRef: "upstream/release" } },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(commands).toEqual([]);
      expect(launches).toEqual([
        expect.objectContaining({
          threadId: projection.thread.id,
          reuseExistingThread: true,
          workspaceStrategy: { type: "auto", baseRef: "upstream/release" },
        }),
      ]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("uses the current local branch when an older server reports no default", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        launches,
        listRefs: () =>
          Effect.succeed(
            refsResult([
              { name: "feature/local", current: true, isDefault: false, worktreePath: null },
            ]),
          ),
      });
      yield* startThreadTurn({ ...automaticWorktreeTurn, serverResolvesWorktreeBase: false }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      expect(launches).toEqual([withBaseRef("feature/local")]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("fails clearly without launching when no valid automatic base exists", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      for (const isRepo of [true, false]) {
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          launches,
          listRefs: () => Effect.succeed(refsResult([], isRepo)),
        });
        const failure = yield* startThreadTurn(automaticWorktreeTurn).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.flip,
        );
        expect(failure).toBeInstanceOf(OrchestrationDispatchCommandError);
        expect(failure.message).toContain("base branch");
      }
      expect(launches).toEqual([]);
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("propagates lookup failure without launching or retrying", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      let lookupCount = 0;
      const refsFailure = new GitCommandError({
        operation: "listRefs",
        command: "git",
        cwd: "/workspace/project",
        detail: "Repository unavailable",
      });
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        launches,
        listRefs: () =>
          Effect.suspend(() => {
            lookupCount += 1;
            return Effect.fail(refsFailure);
          }),
      });
      const failure = yield* startThreadTurn(automaticWorktreeTurn).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );
      expect(failure).toBe(refsFailure);
      expect(lookupCount).toBe(1);
      expect(launches).toEqual([]);
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestCrypto)),
  );
});
