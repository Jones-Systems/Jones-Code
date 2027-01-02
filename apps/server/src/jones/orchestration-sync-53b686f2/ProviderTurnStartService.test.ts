// Jones coverage from the Jones version of orchestration-v2/ProviderTurnStartService.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream deleted;
   migrate them to Story before adding cases. */
import { WriterRetirementPendingError } from "../providerRetirement/admissionWait.ts";
import { WriterRetirementError } from "../providerRetirement/RetirementLedger.ts";
import { ProviderTransferRefused } from "../providerRetirement/transferPreflight.ts";
import { RuntimeUseError } from "../cleanup/RuntimeUseProtocol.ts";
import { UNCONFIRMED_START_MESSAGE } from "../provider/startFailureMessage.ts";
import * as StartRefusals from "../startRefusal/Store.ts";
import * as RestartPreparation from "../orchestration/RestartPreparation.ts";
import * as StartAdmission from "../provider/StartAdmission.ts";
import {
  CodexPendingStartStop,
  CodexQueuedStartStop,
} from "../provider/codex/CodexLateStartRecovery.ts";
import { makeConversationFolderFixture } from "../conversationWorkspace/ConversationFolder.testkit.ts";
import * as ConversationPolicy from "../conversationWorkspace/ConversationPolicy.ts";
import * as PlannedUpdateContinuity from "../updates/PlannedUpdateContinuityService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderSwitchService from "../../orchestration-v2/ProviderSwitchService.ts";
import { WORK_MODE_SENTINEL } from "@t3tools/shared/jones/workMode";
import {
  registerReaderAdmissionStartTests,
  type ReaderAdmissionHarnessInput,
} from "../goals/continuity/readerAdmissionStart.testkit.ts";
import * as ContinuityAdmissionTestkit from "../goals/continuity/admission.testkit.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import { registerPreSessionFailureTests } from "../workspaceRecreation/PreSessionFailure.testkit.ts";
import { inheritedBackgroundTurnItemsOf } from "../orchestration/MemoryProjectionStore.ts";
import { bindRecreatedCheckout } from "../workspaceRecreation/BindingCommit.ts";
import { git as nativeGit } from "../workspaceRetirement/Filesystem.ts";
import { worktreeProjectFolder } from "../git/worktreeFolders.ts";
import {
  acquireNativeFixture,
  releaseNativeFixture,
} from "../workspaceRecreation/Native.testkit.ts";
import {
  binding as checkoutBinding,
  incarnation as checkoutIncarnation,
} from "../workspaceRetirement/OutputAttestation.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ProjectId,
  TurnItemId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { GoalContinuityError } from "@t3tools/contracts/jones/goalContinuity";
import {
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../../workspace/workspaceLease.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProviderTurnStartTestkit from "../orchestration/ProviderTurnStart.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as DelegateLaunches from "../../orchestration-v2/DelegateLaunches.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ContextHandoffService from "../../orchestration-v2/ContextHandoffService.ts";
import { withInlineContext } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as CheckpointRollbackService from "../../orchestration-v2/CheckpointRollbackService.ts";
import * as ProviderTurnControlService from "../../orchestration-v2/ProviderTurnControlService.ts";
import * as RunFinalizationService from "../../orchestration-v2/RunFinalizationService.ts";
import * as RuntimeRequestService from "../../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStart from "../../orchestration-v2/ProviderTurnStartService.ts";
import * as RunExecutionService from "../../orchestration-v2/RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import { layerNoTaskFolders } from "../orchestration/ProviderTurnStart.testkit.ts";
import * as CheckpointService from "../../orchestration-v2/CheckpointService.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as Stream from "effect/Stream";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as BackgroundCompactionService from "../../orchestration-v2/BackgroundCompactionService.ts";

// Upstream's turn starts pace delegate launches; no provider instance reports limits here.
const layerDelegateLaunches = DelegateLaunches.layer.pipe(
  Layer.provide(ProviderInstanceRegistry.layerEmpty),
);

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);
// Layer.mock answers a missing member with a defect. An own `undefined` key keeps an
// optional capability absent, which the mock's parameter type cannot express under
// exactOptionalPropertyTypes; the keys stay checked against the service shape.
const absentOptional = <S extends object>(...keys: ReadonlyArray<keyof S & string>): {} =>
  Object.fromEntries(keys.map((key) => [key, undefined]));
const decodeDomainEventExit = Schema.decodeUnknownExit(Schema.toType(OrchestrationV2DomainEvent));

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
// fs.realpath applies `..` and `.` before following symlinks.
const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};
const layerWorktreeLocation = (
  worktreesDir = managedWorktreesDir,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(settings),
  );

// Jones exact checkout recreation runs through the real Git driver and native fixture; the
// harness observes each call without replacing the adapter.
type RecreateCheckout = NonNullable<GitVcsDriver.GitVcsDriver["Service"]["recreateCheckout"]>;
interface RecreationFixtureBinding {
  readonly projectRoot: string;
  readonly baseDir: string;
  readonly worktreesDir: string;
  readonly observe?: (
    input: Parameters<RecreateCheckout>[0],
    invoke: () => ReturnType<RecreateCheckout>,
  ) => ReturnType<RecreateCheckout>;
}
const observedRecreationLayer = (
  binding: RecreationFixtureBinding | undefined,
  recreateCheckout: ReturnType<typeof vi.fn<RecreateCheckout>>,
) =>
  binding === undefined
    ? Layer.empty
    : Layer.effect(
        GitVcsDriver.GitVcsDriver,
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const actual = driver.recreateCheckout;
          if (actual === undefined) return yield* Effect.die("Real recreation adapter unavailable");
          recreateCheckout.mockImplementation((input) =>
            binding.observe === undefined
              ? actual(input)
              : binding.observe(input, () => actual(input)),
          );
          return GitVcsDriver.GitVcsDriver.of({ ...driver, recreateCheckout });
        }),
      ).pipe(
        Layer.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(binding.projectRoot, binding.baseDir)),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

class NativeTurnStartFixtureError extends Schema.TaggedError<NativeTurnStartFixtureError>()(
  "NativeTurnStartFixtureError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Native turn-start fixture operation failed";
  }
}

const nativeFixtureOperation = <A>(action: () => Promise<A>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) => new NativeTurnStartFixtureError({ cause }),
  }).pipe(Effect.uninterruptible);

const initializeTestCheckout = (fileSystem: FileSystem.FileSystem, worktreePath: string) =>
  fileSystem.makeDirectory(worktreePath, { recursive: true }).pipe(
    Effect.andThen(() =>
      nativeFixtureOperation(() => nativeGit(worktreePath, ["init", "-b", "feature/restore"])),
    ),
    Effect.asVoid,
  );

const startRecreationFixture = Effect.gen(function* () {
  const fixture = yield* Effect.acquireRelease(
    nativeFixtureOperation(acquireNativeFixture),
    (fixture) => nativeFixtureOperation(() => releaseNativeFixture(fixture)).pipe(Effect.orDie),
  );
  const fs = yield* FileSystem.FileSystem;
  yield* nativeFixtureOperation(() =>
    nativeGit(fixture.checkout, ["branch", "-m", "feature/restore"]),
  );
  return { ...fixture, fs };
});

function startWithMissingWorktree(
  worktreePath: string,
  realPaths: Record<string, string> = {
    [managedWorktreesDir]: managedWorktreesDir,
    [`${managedWorktreesDir}/project`]: `${managedWorktreesDir}/project`,
  },
  native?: RecreationFixtureBinding & { readonly fileSystem: FileSystem.FileSystem },
  recovery?: {
    readonly branch: string | null;
    readonly failedRestore?: boolean;
    readonly replay?: boolean;
    /** Replaces the triggering message's identity and provenance fields. */
    readonly message?: Record<string, unknown>;
    readonly relationshipToParent?: "subagent" | "fork";
    /** Requests the thread already has when the turn starts. */
    readonly requests?: ReadonlyArray<Record<string, unknown>>;
  },
  createWorktreeFailure?: GitCommandError,
) {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make(
    (recovery?.message?.id as string | undefined) ??
      "message_provider_turn_start_projection_failure",
  );
  const recoveryId = RuntimeRequestId.make("earlier-checkout-recovery");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const branchAnswer = recovery?.failedRestore === true || recovery?.replay === true;
  let projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: recovery === undefined ? "feature/restore" : recovery.branch,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      worktreePath,
      lineage: {
        parentThreadId: null,
        relationshipToParent: recovery?.relationshipToParent ?? null,
        rootThreadId: threadId,
      },
    },
    runs: [
      {
        id: runId,
        status: "starting",
        threadId,
        providerInstanceId: ProviderInstanceId.make("missing-worktree-provider"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("missing-worktree-provider"),
          model: "synthetic",
        },
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
        startedAt: null,
      },
    ],
    nodes: [{ id: rootNodeId, runId, kind: "root_turn", checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [
      {
        id: providerThreadId,
        providerSessionId,
        providerInstanceId: ProviderInstanceId.make("missing-worktree-provider"),
        driver: ProviderDriverKind.make("codex"),
        nativeThreadRef: null,
      },
    ],
    providerTurns: [],
    messages: [
      {
        id: messageId,
        text: "Continue",
        attachments: [],
        ...(recovery === undefined ? {} : { createdBy: "user", creationSource: "web" }),
        ...recovery?.message,
        ...(!branchAnswer
          ? {}
          : {
              context: {
                version: 1,
                records: [],
                checkoutRecovery: { requestId: recoveryId, choice: "branch" },
              },
            }),
      },
    ],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    runtimeRequests: recovery?.requests ?? [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(
    ({
      events,
      checkoutRecreation,
    }: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0]) =>
      Effect.sync(() => {
        const committedEvents =
          checkoutRecreation === undefined
            ? events
            : bindRecreatedCheckout(projection.thread, checkoutRecreation, events);
        if (committedEvents === null) {
          return { committed: false, storedEvents: [] } as never;
        }
        for (const event of committedEvents)
          projection = ProjectionStore.applyToProjection(projection, event);
        return { committed: true, storedEvents: [] } as never;
      }),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(
    (input) =>
      createWorktreeFailure !== undefined
        ? Effect.fail(createWorktreeFailure)
        : recovery?.replay === true
          ? Effect.promise(() =>
              nativeGit(input.cwd, ["worktree", "add", "--", input.path!, input.refName]),
            ).pipe(Effect.as({} as never))
          : Effect.succeed({} as never),
  );
  const listLocalBranchNames = vi.fn(() => Effect.succeed(["feature/restore"]));
  const recreateCheckout = vi.fn<RecreateCheckout>();
  const recreationLayer = observedRecreationLayer(native, recreateCheckout);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(CommandReceiptStoreV2)({}),
        Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ThreadViewers.layer,
        BackgroundCompactionService.layer,
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          pendingSetup: () => Effect.undefined,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
        }),
        layerNoTaskFolders,
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
          readAutoAccountBinding: () => Effect.undefined,
          writeIfRunCurrent,
          assertRuntimeStopStartAllowed: () => Effect.void,
        }),
        Layer.mock(StartRefusals.StartRefusals)({ cross: () => Effect.void }),
        Layer.mock(RestartPreparation.RestartPreparation)({ assertThreadOpen: () => Effect.void }),
        Layer.succeed(StartAdmission.StartAdmission, {
          capture: () =>
            Effect.succeed({
              revalidate: Effect.void,
              classifyResume: Effect.succeed("native_resume"),
            }),
        }),
        ContinuityAdmissionTestkit.layerAbsent,
        ControlAdmission.layer,
        layerIdAllocator,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        FileSystem.layerNoop({
          // A native fixture reports the real checkout; the logical rows keep every path missing.
          exists: (target: string) =>
            native === undefined ? Effect.succeed(false) : native.fileSystem.exists(target),
          readDirectory: (target: string) =>
            native === undefined ? Effect.succeed([]) : native.fileSystem.readDirectory(target),
          ...(native === undefined ? {} : { lstat: native.fileSystem.lstat }),
          realPath: (target: string) => {
            const resolved = realPaths[normalize(target)];
            return resolved === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                  }),
                )
              : Effect.succeed(resolved);
          },
        }),
        layerWorktreeLocation(native?.worktreesDir),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          findSavedWorktreeHead: () => Effect.succeed(null),
          pruneWorktrees,
          createWorktree,
          listLocalBranchNames,
          repositoryRoot: (cwd) => Effect.succeed(cwd),
          ...(recovery === undefined
            ? {}
            : {
                hasCommit: () => Effect.succeed(true),
                resolveWorktreeBaseRemote: () =>
                  recovery.replay === true
                    ? Effect.succeed(null)
                    : Effect.fail(
                        new GitCommandError({
                          cwd: native?.projectRoot ?? "/repo",
                          operation: "recovery-test",
                          command: "git fetch",
                          detail: "fixture remote failure",
                        }),
                      ),
              }),
        }),
        ...(recovery === undefined
          ? []
          : [
              Layer.mock(ConversationPolicy.ConversationPolicy)({ ownsPath: () => false }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getCatalogSource: () => undefined,
                getInstance: () => Effect.succeed({ driverKind: "codex" } as never),
              }),
            ]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: native?.projectRoot ?? "/tmp/provider-turn-start-project",
              trackedFolders: [],
            } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: native?.projectRoot ?? "/tmp/provider-turn-start-project",
              trackedFolders: [],
            } as never),
        }),
        layerDelegateLaunches,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          ...(!branchAnswer
            ? {}
            : {
                getRuntimeRequest: () =>
                  Effect.succeed(
                    projection.runtimeRequests.find((request) => request.id === recoveryId) ??
                      ({
                        id: recoveryId,
                        nodeId: NodeId.make("earlier-checkout-recovery-node"),
                        kind: "user_input",
                        status: "resolved",
                        answers: { "checkout-recovery": ["branch"] },
                        responseCapability: {
                          type: "message",
                          checkoutRecovery: {
                            worktreePath,
                            branch: recovery?.branch,
                            resumeBranch: recovery?.branch,
                            messageId,
                          },
                        },
                      } as never),
                  ),
              }),
          getThreadRecords: () => {
            projectionReadCount += 1;
            return Effect.succeed(projection);
          },
          getTurnItem: () => Effect.succeed(null),
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              omittedCompletedRuns: false,
              routableSubagents: [],
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            });
          },
          getInheritedBackgroundTurnItems: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          reconcileThreadBindingPublication: () => Effect.succeed(null),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
    // The start effect reads the optional recreation driver from its own context.
    Layer.provideMerge(recreationLayer),
    Layer.provide(NodeCrypto.layer),
  );

  const run = Effect.gen(function* () {
    return yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
      threadId,
      runId,
      willRetry: recovery === undefined || recovery.replay === true,
    });
  }).pipe(Effect.provide(layer));
  return {
    start: run.pipe(Effect.flip),
    run,
    pruneWorktrees,
    createWorktree,
    recreateCheckout,
    writeIfRunCurrent,
    startRootRun,
    projectionReads: () => projectionReadCount,
    projection: () => projection,
  };
}

const conversationCheckoutName = "conversation-12345678-abcd-4abc-8def-123456789abc";

effectIt.effect.each([
  { branch: "feature/restore", choices: ["conversation", "branch", "default"] },
  { branch: null, choices: ["conversation", "default"] },
  { branch: "feature/restore", failedRestore: true, choices: ["conversation", "default"] },
  {
    worktree: conversationCheckoutName,
    branch: "feature/restore",
    choices: ["conversation", "branch", "default"],
  },
])("offers native recovery for a missing worktree: %j", (scenario) =>
  Effect.gen(function* () {
    const f = yield* startRecreationFixture;
    const path = `${f.root}/managed/${scenario.worktree ?? "project/removed"}`;
    const harness = startWithMissingWorktree(
      path,
      {
        [`${f.root}/managed`]: `${f.root}/managed`,
        [`${f.root}/managed/project`]: `${f.root}/managed/project`,
      },
      {
        projectRoot: f.repo,
        baseDir: `${f.root}/state`,
        worktreesDir: `${f.root}/managed`,
        fileSystem: f.fs,
      },
      scenario,
    );
    yield* harness.run;
    const { runs, messages, turnItems, runtimeRequests, thread } = harness.projection();
    expect(runs[0]?.status).toBe("failed");
    expect(messages[0]?.text).toBe("Continue");
    expect(thread.branch).toBe(scenario.branch);
    const request = turnItems.find((item) => item.type === "user_input_request");
    expect(turnItems).toContainEqual(
      expect.objectContaining({ type: "error", title: "Checkout unavailable" }),
    );
    expect(request?.questions[0]?.options.map((option) => option.value)).toEqual(scenario.choices);
    expect(runtimeRequests).toMatchObject([
      { status: "pending", responseCapability: { type: "message" } },
    ]);
    if (scenario.failedRestore)
      expect(request?.questions[0]?.question).toMatch(/remote or branch could not be resolved/);
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.createWorktree).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const ownerAnswerId = "async-answer:user-response-owner-answer";

// An owner's answer to a deferred question reaches the turn as a server-created message. It must
// be offered the same recovery as a typed message, with the answer kept for the recovered turn.
effectIt.effect("offers recovery when the owner's deferred answer starts the turn", () =>
  Effect.gen(function* () {
    const f = yield* startRecreationFixture;
    const harness = startWithMissingWorktree(
      `${f.root}/managed/project/removed`,
      {
        [`${f.root}/managed`]: `${f.root}/managed`,
        [`${f.root}/managed/project`]: `${f.root}/managed/project`,
      },
      {
        projectRoot: f.repo,
        baseDir: `${f.root}/state`,
        worktreesDir: `${f.root}/managed`,
        fileSystem: f.fs,
      },
      {
        branch: "feature/restore",
        message: {
          id: ownerAnswerId,
          text: "Use the second option",
          createdBy: "user",
          creationSource: "server",
          context: {
            version: 1,
            records: [],
            ownerAnswer: { requestId: "user-response-owner-answer" },
          },
        },
      },
    );
    yield* harness.run;
    const { messages, turnItems, runtimeRequests } = harness.projection();
    expect(messages[0]?.text).toBe("Use the second option");
    expect(turnItems.find((item) => item.type === "user_input_request")?.questions[0]?.id).toBe(
      "checkout-recovery",
    );
    expect(runtimeRequests).toMatchObject([
      {
        status: "pending",
        responseCapability: { type: "message", checkoutRecovery: { messageId: ownerAnswerId } },
      },
    ]);
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each([
  {
    label: "an answer an agent relayed",
    message: { id: ownerAnswerId, createdBy: "user", creationSource: "server" },
  },
  {
    label: "a marked answer sent from another thread",
    message: {
      id: ownerAnswerId,
      createdBy: "user",
      creationSource: "server",
      senderThreadId: "sender-thread",
      context: {
        version: 1,
        records: [],
        ownerAnswer: { requestId: "user-response-owner-answer" },
      },
    },
  },
  {
    label: "a marker on a message that is not that answer",
    message: {
      createdBy: "user",
      creationSource: "server",
      context: {
        version: 1,
        records: [],
        ownerAnswer: { requestId: "user-response-owner-answer" },
      },
    },
  },
])("does not offer checkout recovery for $label", ({ message }) =>
  Effect.gen(function* () {
    const f = yield* startRecreationFixture;
    const harness = startWithMissingWorktree(
      `${f.root}/managed/project/removed`,
      {
        [`${f.root}/managed`]: `${f.root}/managed`,
        [`${f.root}/managed/project`]: `${f.root}/managed/project`,
      },
      {
        projectRoot: f.repo,
        baseDir: `${f.root}/state`,
        worktreesDir: `${f.root}/managed`,
        fileSystem: f.fs,
      },
      { branch: "feature/restore", message },
    );
    const error = yield* harness.start;
    expect(error).toMatchObject({ cause: { reason: "source_unavailable" } });
    expect(harness.projection().runtimeRequests).toEqual([]);
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const automaticWakes = [
  {
    label: "a child task's result",
    message: {
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: { parentRunId: "parent-run", generation: 1, taskIds: ["task"] },
    },
  },
  {
    label: "a pull request watch",
    message: {
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "monitor" }, outcome: "updated" },
    },
  },
  {
    label: "a message from another thread",
    message: { createdBy: "agent", creationSource: "mcp", senderThreadId: "sender-thread" },
  },
] as const;
const [childResult, pullRequestWatch, peerMessage] = automaticWakes;

const openCheckoutQuestion = (worktreePath: string) => ({
  id: "checkout-recovery:earlier-run",
  nodeId: "earlier-question",
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "message",
    checkoutRecovery: { worktreePath, branch: "feature/restore", messageId: "earlier-message" },
  },
});

const wakeWithMissingCheckout = Effect.fnUntraced(function* (
  recovery: (
    worktreePath: string,
  ) => Omit<NonNullable<Parameters<typeof startWithMissingWorktree>[3]>, "branch">,
) {
  const f = yield* startRecreationFixture;
  const worktreePath = `${f.root}/managed/project/removed`;
  return startWithMissingWorktree(
    worktreePath,
    {
      [`${f.root}/managed`]: `${f.root}/managed`,
      [`${f.root}/managed/project`]: `${f.root}/managed/project`,
    },
    {
      projectRoot: f.repo,
      baseDir: `${f.root}/state`,
      worktreesDir: `${f.root}/managed`,
      fileSystem: f.fs,
    },
    { branch: "feature/restore", ...recovery(worktreePath) },
  );
});

// Nobody is at the keyboard for these, so failing one loses it. It waits in the queue instead,
// and the owner gets the question a typed message would raise.
effectIt.effect.each(automaticWakes)(
  "keeps $label queued and asks the owner about its missing checkout",
  ({ message }) =>
    Effect.gen(function* () {
      const harness = yield* wakeWithMissingCheckout(() => ({ message }));
      yield* harness.run;
      const { runs, turnItems, runtimeRequests } = harness.projection();
      expect(runs).toMatchObject([{ status: "queued", queueHeld: true, completedAt: null }]);
      expect(runtimeRequests).toMatchObject([
        {
          status: "pending",
          responseCapability: {
            type: "message",
            checkoutRecovery: { branch: "feature/restore", messageId: runs[0]?.userMessageId },
          },
        },
      ]);
      const question = turnItems.find((item) => item.type === "user_input_request");
      expect(question?.questions[0]?.options.map((option) => option.value)).toEqual([
        "conversation",
        "branch",
        "default",
      ]);
      expect(turnItems.filter((item) => item.type === "error")).toEqual([]);
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.createWorktree).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("a second wake waits for the open checkout question without asking again", () =>
  Effect.gen(function* () {
    const harness = yield* wakeWithMissingCheckout((worktreePath) => ({
      message: childResult.message,
      requests: [openCheckoutQuestion(worktreePath)],
    }));
    yield* harness.run;
    const { runs, turnItems, runtimeRequests } = harness.projection();
    expect(runs).toMatchObject([{ status: "queued", queueHeld: true }]);
    expect(runtimeRequests.map((request) => request.id)).toEqual(["checkout-recovery:earlier-run"]);
    expect(turnItems).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("a wake whose recovery choice failed waits again under a new question", () =>
  Effect.gen(function* () {
    const askedId = "checkout-recovery:run_provider_turn_start_projection_failure";
    const harness = yield* wakeWithMissingCheckout(() => ({
      failedRestore: true,
      message: childResult.message,
      requests: [{ id: askedId, status: "resolved", responseCapability: { type: "message" } }],
    }));
    yield* harness.run;
    const { runs, turnItems, runtimeRequests } = harness.projection();
    expect(runs).toMatchObject([{ status: "queued", queueHeld: true }]);
    expect(runtimeRequests.map(({ id, status }) => [id, status])).toEqual([
      [askedId, "resolved"],
      [`${askedId}:2`, "pending"],
    ]);
    const question = turnItems.find((item) => item.type === "user_input_request");
    expect(question?.questions[0]?.question).toMatch(/remote or branch could not be resolved/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each([
  {
    label: "a subagent thread's wake",
    recovery: { relationshipToParent: "subagent" as const, message: peerMessage.message },
  },
  {
    label: "a scheduled task",
    recovery: { message: { ...pullRequestWatch.message, scheduledTaskId: "scheduled-task" } },
  },
  {
    label: "buffered provider output",
    recovery: { message: { ...pullRequestWatch.message, creationSource: "provider" } },
  },
])("still fails $label on a missing checkout", ({ recovery }) =>
  Effect.gen(function* () {
    const harness = yield* wakeWithMissingCheckout(() => recovery);
    const error = yield* harness.start;
    expect(error).toMatchObject({ cause: { reason: "source_unavailable" } });
    expect(harness.projection().runs[0]?.status).not.toBe("queued");
    expect(harness.projection().runtimeRequests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each(["project/removed", conversationCheckoutName])(
  "a provider startup retry keeps the recovered binding for %s and does not restore twice",
  (worktree) =>
    Effect.gen(function* () {
      const f = yield* startRecreationFixture;
      const managed = `${f.root}/managed`;
      const parent = `${managed}/project`;
      yield* f.fs.makeDirectory(parent, { recursive: true });
      yield* nativeFixtureOperation(() => nativeGit(f.repo, ["worktree", "remove", f.checkout]));
      const harness = startWithMissingWorktree(
        `${managed}/${worktree}`,
        { [managed]: managed, [parent]: parent },
        {
          projectRoot: f.repo,
          baseDir: `${f.root}/state`,
          worktreesDir: managed,
          fileSystem: f.fs,
        },
        { branch: "feature/restore", replay: true },
      );
      const first = yield* harness.start;
      expect(first).toMatchObject({
        cause: { cause: "simulated inherited-background projection failure" },
      });
      const { thread, runs, runtimeRequests } = harness.projection();
      // Handoff successors move into the project's folder: its name plus a digest of its root.
      const projectFolder = worktreeProjectFolder(f.repo, yield* Path.Path);
      const recoveryParent =
        worktree === conversationCheckoutName ? `${managed}/${projectFolder}` : parent;
      expect(thread.worktreePath).toContain(`${recoveryParent}/recovered-`);
      expect(
        (yield* nativeFixtureOperation(() =>
          nativeGit(thread.worktreePath!, ["branch", "--show-current"]),
        ))
          .toString()
          .trim(),
      ).toBe("feature/restore");
      expect(runtimeRequests).toMatchObject([
        {
          status: "resolved",
          responseCapability: {
            checkoutRecovery: {
              applied: {
                runId: runs[0]?.id,
                path: thread.worktreePath,
                branch: "feature/restore",
              },
            },
          },
        },
      ]);
      const retry = yield* harness.start;
      expect(retry).toMatchObject({
        cause: { cause: "simulated inherited-background projection failure" },
      });
      expect(harness.projection().thread.worktreePath).toBe(thread.worktreePath);
      expect(harness.createWorktree).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Jones exact checkout recreation owns missing managed checkouts. Every row runs on the native
// fixture through the real Git driver. Upstream's logical restore must never create one too, so
// `createWorktree` stays at zero where upstream counted its own managed recreation.
effectIt.effect.each([
  {
    label: "<managed>/<repo>/<branch>",
    worktreePath: `${managedWorktreesDir}/project/feature-restore`,
    recreated: true,
  },
  {
    label: "<managed>/conversation-<uuid>",
    worktreePath: `${managedWorktreesDir}/${conversationCheckoutName}`,
    recreated: true,
  },
  {
    label: "the real path of a symlinked managed folder",
    worktreePath: "/real-worktrees/project/feature-restore",
    realPaths: { [managedWorktreesDir]: "/real-worktrees", "/real-worktrees": "/real-worktrees" },
    recreated: true,
  },
  {
    label: "a path outside the managed folder",
    worktreePath: "/tmp/provider-turn-start-project/.git/hooks",
    recreated: false,
  },
  {
    label: "a symlink inside the managed folder that leads out",
    worktreePath: `${managedWorktreesDir}/project/hooks`,
    realPaths: {
      [managedWorktreesDir]: managedWorktreesDir,
      [`${managedWorktreesDir}/project`]: "/tmp/provider-turn-start-project/.git",
    },
    recreated: false,
  },
  {
    label: "a folder nested below a worktree",
    worktreePath: `${managedWorktreesDir}/project/feature-restore/link/hooks`,
    recreated: false,
  },
  {
    label: "'..' out of the managed folder",
    worktreePath: `${managedWorktreesDir}/project/../../outside`,
    recreated: false,
  },
  { label: "a relative path", worktreePath: "project/feature-restore", recreated: false },
])("recreates a missing worktree only at the managed location: $label", (input) =>
  Effect.gen(function* () {
    const f = yield* startRecreationFixture;
    const remap = (value: string) =>
      value
        .replace(managedWorktreesDir, `${f.root}/managed`)
        .replace("/real-worktrees", `${f.root}/real-worktrees`)
        .replace("/tmp/provider-turn-start-project", f.repo);
    const worktreePath = remap(input.worktreePath);
    const realPaths = Object.fromEntries(
      Object.entries(
        input.realPaths ?? {
          [managedWorktreesDir]: managedWorktreesDir,
          [`${managedWorktreesDir}/project`]: `${managedWorktreesDir}/project`,
        },
      ).map(([from, to]) => [remap(from), remap(to)]),
    );
    let prior: string | undefined;
    if (input.recreated) {
      yield* f.fs.makeDirectory(worktreePath.slice(0, worktreePath.lastIndexOf("/")), {
        recursive: true,
      });
      yield* nativeFixtureOperation(() =>
        nativeGit(f.repo, ["worktree", "move", f.checkout, worktreePath]),
      );
      prior = checkoutIncarnation(
        yield* nativeFixtureOperation(() => checkoutBinding(worktreePath)),
      );
      yield* f.fs.remove(worktreePath, { recursive: true });
    }
    const harness = startWithMissingWorktree(worktreePath, realPaths, {
      projectRoot: f.repo,
      baseDir: `${f.root}/state`,
      worktreesDir: remap(managedWorktreesDir),
      fileSystem: f.fs,
    });
    const failure = yield* harness.start;
    expect(failure).toBeInstanceOf(ProviderTurnStart.ProviderTurnStartError);
    expect(failure.cause).toBeInstanceOf(ProjectionStore.ProjectionStoreReadError);
    expect(failure.cause).toMatchObject({
      cause: "simulated inherited-background projection failure",
    });
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.recreateCheckout).toHaveBeenCalledTimes(input.recreated ? 1 : 0);
    expect(harness.createWorktree).not.toHaveBeenCalled();
    if (input.recreated) {
      expect(
        checkoutIncarnation(yield* nativeFixtureOperation(() => checkoutBinding(worktreePath))),
      ).not.toBe(prior);
      expect(
        (yield* nativeFixtureOperation(() => nativeGit(worktreePath, ["rev-parse", "HEAD"])))
          .toString()
          .trim(),
      ).toBe(f.source.head);
      expect(
        (yield* nativeFixtureOperation(() => nativeGit(worktreePath, ["symbolic-ref", "HEAD"])))
          .toString()
          .trim(),
      ).toBe("refs/heads/feature/restore");
      expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
        expect.objectContaining({
          checkoutRecreation: { worktreePath, branch: "feature/restore" },
        }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

function makeLocalCommandHarness(
  input: ReaderAdmissionHarnessInput & {
    readonly keepWarm?: boolean;
    readonly unattended?: boolean;
    readonly conversations?: Partial<ConversationPolicy.ConversationPolicy["Service"]>;
    readonly registry?: Partial<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]>;
    readonly plannedContinuity?: Partial<
      PlannedUpdateContinuity.PlannedUpdateContinuity["Service"]
    >;
    readonly switchPlan?: ProviderSwitchService.ProviderSwitchServiceV2["Service"]["plan"];
    readonly manager?: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly resumeDisposition?: "unsent" | "native_resume" | "held";
    /** Distinguishes harness ids when one case starts several runs. */
    readonly identity?: string;
    readonly driver?: "codex" | "claudeAgent";
    readonly recreation?: RecreationFixtureBinding;
    readonly runtimeRecoveryRead?: () => Effect.Effect<
      void,
      ProjectionStore.ProjectionStoreReadError
    >;
    readonly manualContinuation?: boolean;
    readonly nativeResumeUnsupported?: boolean;
    readonly steeringRestart?: boolean;
    readonly nativeGoals?: boolean;
    readonly canForkWhileSourceRunning?: boolean;
    readonly exposesNativeTurnId?: boolean;
    readonly goalDriver?: "opencode" | "antigravity";
    readonly worktreePath?: string;
    readonly worktreesDir?: string;
    readonly workspaceRoot?: string;
    readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
    readonly fileSystem?: FileSystem.FileSystem;
    readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
    readonly recreatedBeforeDispatch?: boolean;
    readonly previousNativeSession?: boolean;
    readonly previousMessages?: ReadonlyArray<string>;
    readonly createdBy?: OrchestrationV2ThreadProjection["messages"][number]["createdBy"];
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly logoutFailure?: string;
    readonly openFailure?: unknown;
    readonly ensureThreadFailure?: unknown;
    readonly historyReadFailureAfterFallback?: unknown;
    readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
    readonly interruptOpen?: boolean;
    readonly interruptRunBeforeOpenFailure?: boolean;
    readonly writeFailure?: unknown;
    readonly failReadsAfterRunning?: boolean;
    readonly missingProviderSession?: boolean;
    readonly recoveryReadFailure?: string;
    readonly previousTurn?: {
      readonly runStatus: "failed" | "completed" | "interrupted";
      readonly turnStatus: "running" | "completed" | "interrupted";
      readonly differentThread?: boolean;
      readonly liveSession?: boolean;
      readonly interruptFailure?: boolean;
      readonly interruptCurrentRun?: boolean;
      /** Puts the running turn on an attempt a steering restart superseded. */
      readonly supersededTurn?: boolean;
    };
    /**
     * A side chat whose context targets this run, an earlier run that failed or was cancelled before
     * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
     * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
     */
    readonly sideChat?: {
      readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
      readonly unsentResume?: boolean;
      readonly repeatedResume?: boolean;
      readonly acceptedResume?: boolean;
      readonly restartedResume?: boolean;
      readonly nativeForkFrom?: "idle" | "busy";
      readonly sourceBoundary?: "native" | "synthetic";
      readonly sourceRolledBack?: boolean;
      readonly switchedProvider?: boolean;
      readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
    };
  },
) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const identitySuffix = input.identity === undefined ? "" : `-${input.identity}`;
  const threadId = ThreadId.make(`thread-native-account-command${identitySuffix}`);
  const runId = RunId.make(`run-native-account-command${identitySuffix}`);
  const rootNodeId = NodeId.make(`root-native-account-command${identitySuffix}`);
  const attemptId = RunAttemptId.make(`attempt-native-account-command${identitySuffix}`);
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make(
    input.keepWarm ? "work-mode:test" : "message-native-account-command",
  );
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined
        ? (input.driver ?? "codex")
        : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef:
      input.nativeResume === undefined || input.nativeResume === "missing"
        ? null
        : {
            driver: ProviderDriverKind.make(input.driver ?? "codex"),
            nativeId: "planned-native-thread",
            strength: "strong",
          },
    nativeConversationHeadRef: null,
    ...(input.retireBeforeRevalidation === true
      ? {
          runtimeIdentity: {
            ...ProviderAdapter.identityForRequest(
              ProviderAdapter.requestedRuntimeIdentity(
                run.modelSelection,
                ProviderDriverKind.make(input.driver ?? "codex"),
              ),
              undefined,
            ),
            runtimeGeneration: "reader-admission-writer",
          },
        }
      : {}),
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.keepWarm ? WORK_MODE_SENTINEL : input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? (input.keepWarm ? "system" : "user"),
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    creationSource: input.keepWarm || input.unattended ? "server" : "web",
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      title: "Native account command",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: newInstanceId,
      modelSelection: run.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      settledOverride: null,
      lastVisitedAt: null,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    },
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId && input.manualContinuation
          ? {
              ...candidate,
              nativeThreadRef: {
                driver: candidate.driver,
                nativeId: "side-chat-native",
                strength: "strong" as const,
              },
            }
          : candidate,
      ),
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  let workerPersistence:
    | (Effect.Success<ReturnType<typeof ProviderTurnStartTestkit.makeWorkerPersistence>> & {
        readonly restartPreparation: RestartPreparation.RestartPreparation["Service"];
      })
    | undefined;
  const acceptEvents = (incoming: ReadonlyArray<OrchestrationV2DomainEvent>) => {
    for (const event of incoming) {
      expect(
        isDomainEvent(event),
        isDomainEvent(event) ? undefined : JSON.stringify(decodeDomainEventExit(event)),
      ).toBe(true);
      events.push(event);
      projection = ProjectionStore.applyToProjection(projection, event);
    }
  };
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready" as const,
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  let writerRetired = false;
  const detach = vi.fn<ProviderSessionManager.ProviderSessionManagerV2["Service"]["detach"]>(
    (request) =>
      Effect.sync(() => {
        expect(request.providerSessionId).toBe(providerSessionId);
        expect(request.threadId).toBe(threadId);
        expect(request.requireWriterRetirement).toBe(true);
        writerRetired = true;
      }),
  );
  const captureThreadRetirement = (
    binding: Parameters<
      NonNullable<
        ProviderSessionManager.ProviderSessionManagerV2["Service"]["captureThreadRetirement"]
      >
    >[0],
  ) =>
    Effect.sync(() => {
      if (!writerRetired) return null;
      const original = ProviderAdapter.runtimeBinding(providerThread, "reader-admission-writer");
      if (original === undefined)
        throw new Error("The original writer fixture has no runtime binding.");
      expect(binding).toEqual(original);
      return {
        binding: original,
        awaitRetired: Effect.succeed({ binding: original, evidence: "thread_closed" as const }),
      };
    });
  if (input.retireBeforeRevalidation === true) {
    projection = { ...projection, providerSessions: [providerSession] };
  }
  const startTurn = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>(
    () => Effect.void,
  );
  const sideChatThread = {
    ...projection.providerThreads.find((candidate) => candidate.id === providerThreadId)!,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const resumeTurn = vi.fn((input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
    startTurn(ProviderAdapter.resumeTurnInput(input)),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported ? undefined : resumeTurn,
  };
  const open = vi.fn<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>(
    input.manager?.open ??
      (() =>
        input.sideChat !== undefined
          ? Effect.succeed(sideChatSession as never)
          : input.interruptOpen === true
            ? Effect.interrupt
            : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
              ? Effect.succeed(resumeFallbackSession as never)
              : "ensureThreadFailure" in input
                ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
                : "openFailure" in input
                  ? Effect.sync(() => {
                      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ProviderSessionManager.ProviderSessionOpenError({
                            instanceId: newInstanceId,
                            providerSessionId,
                            cause: input.openFailure,
                          }),
                        ),
                      ),
                    )
                  : input.failReadsAfterRunning === true ||
                      input.previousTurn !== undefined ||
                      input.nativeResume !== undefined
                    ? Effect.succeed({
                        driver: providerThread.driver,
                        providerSession,
                        ensureThread: () => Effect.succeed(providerThread),
                        resumeThread: () =>
                          Effect.succeed(
                            input.nativeResume === "changed"
                              ? {
                                  ...projection.providerThreads[0]!,
                                  nativeThreadRef: {
                                    driver: providerThread.driver,
                                    nativeId: "different-native-thread",
                                    strength: "strong" as const,
                                  },
                                }
                              : projection.providerThreads[0],
                          ),
                      } as never)
                    : Effect.die("A local command must not open a native session.")),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true ||
          input.previousTurn !== undefined ||
          input.nativeResume !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    (write) => {
      const { events: incoming, activeAttemptId, expectedStatus } = write;
      return "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.suspend(() =>
            workerPersistence !== undefined
              ? workerPersistence.sink.writeIfRunCurrent(write)
              : Effect.sync(() => {
                  const current = projection.runs.find((candidate) => candidate.id === runId);
                  const committed =
                    current !== undefined &&
                    current.activeAttemptId === activeAttemptId &&
                    current.status === expectedStatus;
                  if (committed) acceptEvents(incoming);
                  return { committed, storedEvents: [] };
                }),
          );
    },
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        // The project folder: a policy outside it makes the start lease that folder and read again.
        cwd:
          thread.worktreePath ??
          input.recreation?.projectRoot ??
          input.workspaceRoot ??
          "/tmp/native-account-project",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>(
    (id, fields) =>
      id === parentThreadId
        ? Effect.succeed(parentRecords)
        : input.turnStartRead !== undefined &&
            fields.some((field) => field === "runs") &&
            fields.some((field) => field === "providerThreads")
          ? input.turnStartRead().pipe(Effect.map(() => projection))
          : Effect.succeed(projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const readTurnStartContext = () => ({
    ...projection,
    omittedCompletedRuns: false,
    routableSubagents: [],
    hasConversation: projection.messages.some(
      (m) =>
        m.role === "user" &&
        (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
    ),
  });
  const getTurnStartContext = vi.fn(() =>
    input.turnStartRead === undefined
      ? Effect.succeed(readTurnStartContext())
      : input.turnStartRead().pipe(Effect.map(readTurnStartContext)),
  );
  const getRuntimeRecoveryProjection = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getRuntimeRecoveryProjection"]
  >(() =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : (input.runtimeRecoveryRead?.() ?? Effect.void).pipe(
          // The projection is read after the hook, which may replace it.
          Effect.andThen(
            Effect.suspend(() =>
              Effect.as(failReadIfRunning, {
                ...projection,
                routableSubagents: [],
                hasConversation: projection.messages.some(
                  (m) =>
                    m.role === "user" &&
                    (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
                ),
              }),
            ),
          ),
        ),
  );
  // Upstream reads only the inherited background items; they go through the recovery read
  // seam, so its failure, hook, and call count still describe the start's recovery read.
  const getInheritedBackgroundTurnItems: ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"] =
    (read) =>
      getRuntimeRecoveryProjection(read.threadId).pipe(
        Effect.map((recovery) => inheritedBackgroundTurnItemsOf(recovery, read)),
      );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  let admissionOpen = true;
  const revalidateAdmission = Effect.suspend(() =>
    admissionOpen
      ? Effect.void
      : Effect.fail(
          new ProviderAdapter.ProviderRuntimeBindingError({
            driver: providerThread.driver,
            detail: "Original Stop receipt withdrew this start.",
          }),
        ),
  );
  const recreateCheckout = vi.fn<RecreateCheckout>();
  const recreationLayer = observedRecreationLayer(input.recreation, recreateCheckout);
  const project = {
    id: projection.thread.projectId,
    workspaceRoot:
      input.recreation?.projectRoot ?? input.workspaceRoot ?? "/tmp/native-account-project",
    trackedFolders: [],
  } as unknown as Project;
  let setupPending = input.recreatedBeforeDispatch === true;
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(CommandReceiptStoreV2)({}),
        Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ThreadViewers.layer,
        BackgroundCompactionService.layer,
        Layer.mock(ProviderSwitchService.ProviderSwitchServiceV2)({
          plan:
            input.switchPlan ??
            (() =>
              Effect.succeed({
                instanceChanged: false,
                modelChanged: false,
                targetProviderThreadId: providerThreadId,
                releaseProviderSessionIds:
                  input.retireBeforeRevalidation === true &&
                  projection.providerSessions.some((session) => session.id === providerSessionId)
                    ? [providerSessionId]
                    : [],
                transition: { type: "reuse" },
              })),
        }),
        ...(input.conversations === undefined
          ? []
          : [
              // The fixture policy owns no conversation checkout unless a case says so.
              Layer.mock(ConversationPolicy.ConversationPolicy)({
                ownsPath: () => false,
                prepareTurnDirectory: () => Effect.succeed({ previousPath: null, replaced: null }),
                ...input.conversations,
              }),
            ]),
        ...(input.registry === undefined
          ? []
          : [
              // A fixture registry has no catalog source for the final ownership read.
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getCatalogSource: () => undefined,
                ...input.registry,
              }),
            ]),
        ...(input.plannedContinuity === undefined
          ? []
          : [Layer.mock(PlannedUpdateContinuity.PlannedUpdateContinuity)(input.plannedContinuity)]),
        layerNoTaskFolders,
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!setupPending || input.worktreePath === undefined) return;
              setupPending = false;
              return { project, worktreePath: input.worktreePath };
            }),
        }),
        Layer.mock(StartRefusals.StartRefusals)({ cross: () => Effect.void }),
        Layer.mock(RestartPreparation.RestartPreparation)({
          assertThreadOpen: (id) =>
            workerPersistence?.restartPreparation.assertThreadOpen(id) ?? Effect.void,
        }),
        Layer.succeed(StartAdmission.StartAdmission, {
          capture: () =>
            Effect.succeed({
              revalidate: revalidateAdmission,
              classifyResume: Effect.succeed(
                input.resumeDisposition ??
                  (input.sideChat?.unsentResume &&
                  (!input.sideChat.acceptedResume || input.sideChat.restartedResume)
                    ? "unsent"
                    : "native_resume"),
              ),
            }),
        }),
        ContinuityAdmissionTestkit.layerWithRequirement(undefined, input.continuityRead),
        ControlAdmission.layer,

        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
          readAutoAccountBinding: (threadId, instanceId) =>
            Effect.suspend(
              () =>
                workerPersistence?.sink.readAutoAccountBinding?.(threadId, instanceId) ??
                Effect.undefined,
            ),
          // No stopped runtime: the same null/false the optional readers fall back to.
          readStoppedRuntime: () => Effect.succeed(null),
          hasStoppedRuntime: () => Effect.succeed(false),
          // The real sink reports a Stop refusal as a write error carrying its cause.
          assertRuntimeStopStartAllowed: () =>
            revalidateAdmission.pipe(
              Effect.mapError(
                (cause) => new EventSink.EventSinkWriteError({ eventCount: 0, cause }),
              ),
            ),
          withProviderBatch: (effect) =>
            Effect.suspend(() => workerPersistence?.sink.withProviderBatch(effect) ?? effect),
          writeIfRunCurrent,
          write: (write) =>
            Effect.suspend(() =>
              workerPersistence !== undefined
                ? workerPersistence.sink.write(write)
                : Effect.sync(() => {
                    for (const event of write.events) {
                      events.push(event);
                      projection = ProjectionStore.applyToProjection(projection, event);
                    }
                    return [];
                  }),
            ),
        }),
        layerIdAllocator,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        layerWorktreeLocation(input.worktreesDir, input.settings),
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              findSavedWorktreeHead: () => Effect.succeed(null),
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
              repositoryRoot: (cwd) => Effect.succeed(cwd),
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome(project as unknown as ProjectStore.ProjectRow),
        }),
        layerDelegateLaunches,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          // Jones: a side chat inherits the parent runs present when it was created.
          getForkSourceRunIds: () =>
            getThreadRecords(parentThreadId, ["runs"]).pipe(
              Effect.map(({ runs }) => runs.map((run) => run.id)),
              Effect.orDie,
            ),
          getThreadRecords,
          // Upstream reads inherited history through this port; the same records answer it.
          getHandoffItems: (id, runIds) =>
            getThreadRecords(id, ["turnItems"]).pipe(
              Effect.map(({ turnItems }) =>
                turnItems.filter((item) => runIds === undefined || runIds.includes(item.runId)),
              ),
            ),
          getBoundedHandoffItems: (id, runIds) =>
            getThreadRecords(id, ["turnItems"]).pipe(
              Effect.map(({ turnItems }) =>
                turnItems.filter((item) => runIds === undefined || runIds.includes(item.runId)),
              ),
            ),
          getProviderSwitchHistory: (id, runIds) =>
            getThreadRecords(id, ["turnItems"]).pipe(
              Effect.map(({ turnItems }) =>
                turnItems.filter((item) => runIds === undefined || runIds.includes(item.runId)),
              ),
            ),
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getRuntimeRecoveryProjection,
          getInheritedBackgroundTurnItems,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          // No retained binding publication: the start proceeds with its captured target.
          reconcileThreadBindingPublication: () => Effect.succeed(null),
          // Upstream runs the baseline while the session is held for the turn start.
          holdForTurnStart: (_input, effect) => effect,
          ...absentOptional<ProviderSessionManager.ProviderSessionManagerV2["Service"]>(
            "awaitThreadRetirement",
            "hasRetiredWriter",
            "refusesNewConversations",
            "captureThreadRetirement",
          ),
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
            ),
          ...(input.retireBeforeRevalidation === true
            ? {
                detach,
                captureThreadRetirement,
                hasRetiredWriter: ({ providerSessionId: sessionId, threadId: appThreadId }) =>
                  Effect.sync(
                    () =>
                      writerRetired && sessionId === providerSessionId && appThreadId === threadId,
                  ),
              }
            : {}),
          ...input.manager,
          open,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
    // The start effect reads the optional recreation driver from its own context.
    Layer.provideMerge(recreationLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return {
    layer,
    acceptEvents,
    recreateCheckout,
    bindWorkerPersistence: (persistence: NonNullable<typeof workerPersistence>) => {
      workerPersistence = persistence;
    },
    commitWorkerEffect: (
      effect: Parameters<NonNullable<typeof workerPersistence>["commitEffect"]>[0],
    ) =>
      Effect.suspend(() =>
        workerPersistence === undefined
          ? Effect.die("Worker persistence must be bound before accepting its command.")
          : workerPersistence.commitEffect(effect),
      ).pipe(Effect.provide(NodeCrypto.layer)),
    writeWorkerEvents: (write: Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]) =>
      Effect.suspend(() =>
        workerPersistence === undefined
          ? Effect.die("Worker persistence must be bound before publishing its events.")
          : workerPersistence.sink.write(write),
      ),
    assertRestartAdmission: Effect.suspend(() =>
      workerPersistence === undefined
        ? Effect.die("Worker persistence must be bound before checking restart admission.")
        : workerPersistence.restartPreparation.assertThreadOpen(threadId),
    ),
    withdrawAdmission: () => {
      admissionOpen = false;
    },
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getRuntimeRecoveryProjection,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    detach,
    fallbackEnsure: fallbackEnsureThread,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    resumeTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        neverTried: true,
      });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
        neverTried: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

registerReaderAdmissionStartTests(makeLocalCommandHarness);
registerPreSessionFailureTests(makeLocalCommandHarness);

effectIt.effect.each(["retire-then-start", "changed-attempt", "changed-selection"] as const)(
  "restart-required session composition retains retirement before open: %s",
  (mode) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const retired = yield* Deferred.make<void>();
      const detach = vi.fn(() => Effect.void);
      const harness: ReturnType<typeof makeLocalCommandHarness> = makeLocalCommandHarness({
        text: "continue",
        sideChat: { contextRun: "current" },
        switchPlan: ({ projection }) =>
          Effect.succeed({
            instanceChanged: false,
            modelChanged: true,
            targetProviderThreadId: null,
            releaseProviderSessionIds: [projection.providerThreads[0]!.providerSessionId!],
            transition: { type: "restart_and_resume" },
          }),
        manager: {
          detach,
          open: (input) => {
            return Effect.succeed({
              driver: ProviderDriverKind.make("codex"),
              providerSession: {
                ...originalSession,
                id: input.providerSessionId,
                status: "ready",
              },
              resumeThread: (
                resume: Parameters<
                  ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
                >[0],
              ) => Effect.succeed(resume.providerThread),
              startTurn: harness.startTurn,
            } as never);
          },
          captureThreadRetirement: (binding) =>
            Effect.succeed({
              binding,
              awaitRetired: Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(retired)),
                Effect.as({ binding, evidence: "thread_closed" as const }),
              ),
            }),
        },
      });
      const original = harness.projection();
      const provider = original.providerThreads[0]!;
      const originalSession: OrchestrationV2ThreadProjection["providerSessions"][number] = {
        id: provider.providerSessionId!,
        driver: provider.driver,
        providerInstanceId: provider.providerInstanceId,
        status: "ready",
        cwd: "/tmp/native-account-command",
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: original.updatedAt,
        updatedAt: original.updatedAt,
        lastError: null,
      };
      harness.setProjection({
        ...original,
        providerThreads: [
          {
            ...provider,
            nativeThreadRef: {
              driver: provider.driver,
              nativeId: "original-writer",
              strength: "strong",
            },
            runtimeIdentity: {
              ...ProviderAdapter.identityForRequest(
                ProviderAdapter.requestedRuntimeIdentity(
                  original.runs[0]!.modelSelection,
                  provider.driver,
                ),
                undefined,
              ),
              runtimeGeneration: "original-writer-generation",
            },
          },
        ],
        providerSessions: [originalSession],
      });
      const starting = yield* harness.start.pipe(Effect.forkChild);
      yield* Deferred.await(entered).pipe(
        Effect.raceFirst(
          Fiber.join(starting).pipe(
            Effect.andThen(() =>
              Effect.die(
                new Error(
                  `Provider start exited before retirement: ${JSON.stringify(harness.events)}`,
                ),
              ),
            ),
          ),
        ),
      );
      expect(detach).toHaveBeenCalledWith(
        expect.objectContaining({ requireWriterRetirement: true }),
      );
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.events.some((event) => event.type === "provider-session.detached")).toBe(
        false,
      );
      if (mode !== "retire-then-start") {
        const current = harness.projection();
        harness.setProjection({
          ...current,
          runs: current.runs.map((run) => ({
            ...run,
            ...(mode === "changed-attempt"
              ? { activeAttemptId: RunAttemptId.make("replacement-attempt") }
              : { modelSelection: { ...run.modelSelection, model: "changed-after-retirement" } }),
          })),
        });
      }
      yield* Deferred.succeed(retired, undefined);
      yield* Fiber.join(starting);
      if (mode === "retire-then-start") {
        expect(harness.open).toHaveBeenCalledWith(
          expect.objectContaining({
            providerSessionId: `self-configure:${original.runs[0]!.id}:${harness.attemptId}`,
          }),
        );
        expect(harness.events.some((event) => event.type === "provider-session.detached")).toBe(
          true,
        );
        expect(harness.startTurn).toHaveBeenCalledTimes(1);
        expect(harness.startTurn.mock.calls[0]?.[0].providerThread.nativeThreadRef?.nativeId).toBe(
          "original-writer",
        );
      } else {
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startTurn).not.toHaveBeenCalled();
      }
    }),
);

effectIt.effect("session preparation refuses selection drift before provider open", () =>
  Effect.gen(function* () {
    const harness: ReturnType<typeof makeLocalCommandHarness> = makeLocalCommandHarness({
      text: "continue",
      sideChat: { contextRun: "current" },
      switchPlan: () =>
        Effect.sync(() => {
          const projection = harness.projection();
          harness.setProjection({
            ...projection,
            runs: projection.runs.map((run) => ({
              ...run,
              modelSelection: { ...run.modelSelection, model: "changed-during-selection" },
            })),
          });
          return {
            instanceChanged: false,
            modelChanged: true,
            targetProviderThreadId: null,
            releaseProviderSessionIds: [],
            transition: { type: "restart_and_resume" as const },
          };
        }),
    });
    yield* harness.start;
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startTurn).not.toHaveBeenCalled();
    expect(
      harness.events.some(
        (event) =>
          event.type === "provider-thread.updated" &&
          event.payload.providerSessionId?.startsWith("self-configure:"),
      ),
    ).toBe(false);
  }),
);

effectIt.effect(
  "conversation start inherits its parent and uses the proven conversation cwd and prompt",
  () =>
    Effect.gen(function* () {
      const inherit = vi.fn(() => Effect.void);
      const startConversation = vi.fn(() =>
        Effect.succeed({
          binding: { path: "/tmp/proven-conversation" } as ConversationPolicy.Binding,
          context: "CONVERSATION_SOURCE",
        }),
      );
      const harness = makeLocalCommandHarness({
        text: "Start a new conversation request",
        manualContinuation: false,
        sideChat: { contextRun: "current" },
        conversations: {
          inherit,
          lookup: () => Effect.succeed(null),
          startTurn: startConversation,
        },
        registry: {
          getInstance: () =>
            Effect.succeed({
              driverKind: "codex",
              snapshot: {
                getSnapshot: Effect.succeed({ models: [] }),
              },
            } as never),
        },
      });
      yield* harness.start;
      expect(inherit).toHaveBeenCalledWith(
        harness.projection().thread.id,
        ThreadId.make("side-chat-parent"),
      );
      expect(startConversation).toHaveBeenCalledTimes(1);
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: "/tmp/proven-conversation" }),
        }),
      );
      expect(harness.settledRuns, JSON.stringify(harness.events)).toEqual([]);
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun.mock.calls[0]?.[0].resume).toBe(false);
      expect(harness.resumeTurn).not.toHaveBeenCalled();
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain("CONVERSATION_SOURCE");
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
        "Start a new conversation request",
      );
    }),
);

effectIt.effect.each(["idle", "background work"] as const)(
  "a leftover file moves the next turn to an empty folder and retires the old session: %s",
  (mode) =>
    Effect.gen(function* () {
      let harness: ReturnType<typeof makeLocalCommandHarness> | undefined;
      const fixture = yield* makeConversationFolderFixture("thread-native-account-command");
      const old = fixture.binding;
      yield* fixture.policy.startTurn(old.threadId, "previous-run");
      yield* fixture.write(old.path, "CLAUDE.md", "leftover instructions");
      const detach = vi.fn(() => Effect.void);
      let busy = mode === "background work";
      harness = makeLocalCommandHarness({
        text: "continue",
        sideChat: { contextRun: "current" },
        conversations: fixture.policy,
        registry: {
          getInstance: () =>
            Effect.succeed({
              driverKind: "codex",
              snapshot: { getSnapshot: Effect.succeed({ models: [] }) },
            } as never),
        },
        manager: {
          detach,
          get: () =>
            Effect.succeedSome({
              hasPendingBackgroundWorkForThread: () => Effect.sync(() => busy),
            } as never),
          captureThreadRetirement: (binding) =>
            Effect.succeed({
              binding,
              awaitRetired: Effect.succeed({ binding, evidence: "thread_closed" as const }),
            }),
          open: (input) =>
            Effect.succeed({
              driver: ProviderDriverKind.make("codex"),
              providerSession: {
                ...session,
                id: input.providerSessionId,
                cwd: input.runtimePolicy.cwd,
              },
              resumeThread: (
                resume: Parameters<
                  ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
                >[0],
              ) => Effect.succeed(resume.providerThread),
              startTurn: harness!.startTurn,
            } as never),
        },
      });
      const original = harness.projection();
      const provider = original.providerThreads[0]!;
      const session: OrchestrationV2ThreadProjection["providerSessions"][number] = {
        id: provider.providerSessionId!,
        driver: provider.driver,
        providerInstanceId: provider.providerInstanceId,
        status: "ready",
        cwd: old.path,
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: original.updatedAt,
        updatedAt: original.updatedAt,
        lastError: null,
      };
      harness.setProjection({
        ...original,
        thread: {
          ...original.thread,
          lineage: { ...original.thread.lineage, parentThreadId: null },
        },
        providerThreads: [
          {
            ...provider,
            nativeThreadRef: {
              driver: provider.driver,
              nativeId: "original-writer",
              strength: "strong",
            },
            runtimeIdentity: {
              ...ProviderAdapter.identityForRequest(
                ProviderAdapter.requestedRuntimeIdentity(
                  original.runs[0]!.modelSelection,
                  provider.driver,
                ),
                undefined,
              ),
              runtimeGeneration: "original-writer-generation",
            },
          },
        ],
        providerSessions: [session],
      });
      if (busy) {
        const before = harness.projection();
        yield* harness.startWithRetry;
        expect(harness.projection().runs.at(-1)).toMatchObject({
          status: "queued",
          queueHeld: true,
        });
        expect(detach).not.toHaveBeenCalled();
        expect(harness.open).not.toHaveBeenCalled();
        expect((yield* fixture.policy.lookup(old.threadId))?.path).toBe(old.path);
        busy = false;
        harness.setProjection(before);
      }
      yield* harness.start;
      expect(harness.settledRuns, JSON.stringify(harness.events)).toEqual([]);
      const cwd = harness.open.mock.calls[0]![0].runtimePolicy.cwd!;
      expect(cwd).not.toBe(old.path);
      expect(yield* fixture.list(cwd)).toEqual([]);
      expect(yield* fixture.read(old.path, "CLAUDE.md")).toBe("leftover instructions");
      expect((yield* fixture.obligations).map((row) => row.path)).toEqual([old.path]);
      expect(detach).toHaveBeenCalledTimes(1);
      expect(detach).toHaveBeenCalledWith(
        expect.objectContaining({ providerSessionId: session.id, requireWriterRetirement: true }),
      );
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      const sent = harness.startTurn.mock.calls[0]![0];
      expect(sent.providerThread.nativeThreadRef?.nativeId).toBe("original-writer");
      expect(sent.message.text).not.toContain(old.path);
      expect(
        harness
          .projection()
          .turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
      ).toEqual([expect.stringContaining(old.path)]);
    }).pipe(Effect.scoped),
);

effectIt.effect.each(["attached", "unproved-adapter", "explicit-worktree"] as const)(
  "conversation attachment preserves provider-start boundaries: %s",
  (mode) =>
    Effect.gen(function* () {
      const attachForTurn = vi.fn(() => Effect.void);
      const inherit = vi.fn(() => Effect.void);
      const startConversation = vi.fn(() =>
        Effect.succeed({
          binding: { path: "/tmp/proven-conversation" } as ConversationPolicy.Binding,
          context: "SOURCE",
        }),
      );
      const harness = makeLocalCommandHarness({
        text: "continue",
        sideChat: { contextRun: "current" },
        ...(mode === "explicit-worktree"
          ? { worktreePath: "/tmp/explicit-conversation-checkout" }
          : {}),
        conversations: {
          inherit,
          attachForTurn,
          startTurn: startConversation,
          lookup: () =>
            Effect.succeed(
              mode === "attached"
                ? ({
                    state: "attached",
                    ownerThreadId: "another-owner",
                  } as ConversationPolicy.Binding)
                : null,
            ),
        },
        registry: { getInstance: () => Effect.succeed({ driverKind: "opencode" } as never) },
      });
      yield* harness.start;
      if (mode === "explicit-worktree") {
        expect(attachForTurn).not.toHaveBeenCalled();
        expect(inherit).not.toHaveBeenCalled();
        expect(startConversation).not.toHaveBeenCalled();
        expect(harness.open).toHaveBeenCalledTimes(1);
      } else {
        expect(attachForTurn).toHaveBeenCalledTimes(1);
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startTurn).not.toHaveBeenCalled();
      }
    }),
);

effectIt.effect(
  "conversation start surfaces its failure reason on the final retry instead of a generic start error",
  () =>
    Effect.gen(function* () {
      const startError = new ConversationPolicy.ConversationWorkspaceError({
        threadId: "thread-1",
        reason: "storage",
        cause: new Error("Conversation directory identity changed"),
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        conversations: {
          lookup: () => Effect.succeed(null),
          startTurn: () => Effect.fail(startError),
        },
      });
      const retriableFailure = yield* harness.startWithRetry.pipe(Effect.flip);
      expect(retriableFailure.cause).toEqual(startError);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.start;
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          title: "Couldn't open conversation workspace",
          failure: {
            message: "Conversation directory identity changed",
          },
        },
      ]);
      expect(harness.open).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([false, true])(
  "keep-warm opens only with planned-update authorization: %s",
  (allowed) =>
    Effect.gen(function* () {
      const allowWorkStart = vi.fn(() => Effect.succeed(allowed));
      const harness = makeLocalCommandHarness({
        text: "ignored",
        keepWarm: true,
        sideChat: { contextRun: "current" },
        plannedContinuity: { allowWorkStart },
        manager: { get: () => Effect.succeedNone },
      });
      yield* harness.start;
      expect(allowWorkStart).toHaveBeenCalledWith(harness.projection().thread.id, "work-mode:test");
      expect(harness.open).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (!allowed) expect(harness.startTurn).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([
  "matching-default",
  "different-model",
  "explicit-effort",
  "unsupported-effort",
] as const)("configured effort respects provider capabilities and explicit selection: %s", (mode) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex-personal");
    const harness = makeLocalCommandHarness({
      text: "continue",
      sideChat: { contextRun: "current" },
      settings: {
        defaultModelSelection: {
          instanceId,
          model: mode === "different-model" ? "another-model" : "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      registry: {
        getInstance: () =>
          Effect.succeed({
            driverKind: "codex",
            snapshot: {
              getSnapshot: Effect.succeed({
                models: [
                  {
                    slug: "gpt-5.4",
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "reasoningEffort",
                          type: "select",
                          label: "Effort",
                          options: [
                            { id: mode === "unsupported-effort" ? "low" : "high", label: "Effort" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              }),
            },
          } as never),
      },
    });
    if (mode === "explicit-effort") {
      const projection = harness.projection();
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) => ({
          ...run,
          modelSelection: {
            ...run.modelSelection,
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        })),
      });
    }
    yield* harness.start;
    const sent = harness.startTurn.mock.calls[0]?.[0];
    expect(sent).toBeDefined();
    expect(sent?.configuredReasoningEffort).toBe(mode === "matching-default" ? "high" : undefined);
    if (mode === "explicit-effort")
      expect(sent?.modelSelection.options).toEqual([{ id: "reasoningEffort", value: "low" }]);
  }),
);

function layerStartEffectWorker(
  harness: ReturnType<typeof makeLocalCommandHarness>,
  control: Partial<ProviderTurnControlService.ProviderTurnControlServiceV2["Service"]> = {},
) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const stores = yield* Layer.build(ProviderTurnStartTestkit.layerWorkerPersistence);
      return yield* Effect.gen(function* () {
        const persistence = yield* ProviderTurnStartTestkit.makeWorkerPersistence(harness);
        const restartServices = yield* Layer.build(RestartPreparation.layer).pipe(
          Effect.provideService(EventSink.EventSinkV2, persistence.sink),
        );
        const restartPreparation = Context.get(
          restartServices,
          RestartPreparation.RestartPreparation,
        );
        harness.bindWorkerPersistence({ ...persistence, restartPreparation });
        const executor = EffectWorker.layerExecutor.pipe(
          Layer.provide(
            Layer.mergeAll(
              harness.layer,
              Layer.succeed(RestartPreparation.RestartPreparation, restartPreparation),
              ProviderTurnStartTestkit.layerWorkerCleanup,
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                get: () => Effect.succeedNone,
                ...absentOptional<ProviderSessionManager.ProviderSessionManagerV2["Service"]>(
                  "captureThreadRetirement",
                ),
              }),
              Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)(control),
              Layer.mock(RunFinalizationService.RunFinalizationService)({}),
              Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
              Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
              Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              ServerSettings.layerTest(),
            ),
          ),
        );
        const worker = yield* Layer.build(
          EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(Layer.provide(executor)),
        );
        return Context.merge(stores, worker);
      }).pipe(Effect.provide(stores));
    }),
  ).pipe(Layer.provide(NodeCrypto.layer));
}

const enqueueStart = (
  harness: ReturnType<typeof makeLocalCommandHarness>,
  request?: EffectOutbox.OrchestrationEffectRequestV2,
) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const run = harness.projection().runs.at(-1)!;
    const accepted = yield* harness.commitWorkerEffect({
      id: "effect:failed-start",
      commandId: CommandId.make("command:failed-start"),
      request: request ?? { type: "provider-turn.start", runId: run.id },
    });
    expect(accepted.receipt.status).toBe("accepted");
    expect(accepted.committed).toBe(true);
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    expect(yield* receipts.getByCommandId(accepted.receipt.commandId)).toEqual(
      Option.some(accepted.receipt),
    );
    const events = yield* EventStore.EventStoreV2;
    const committed = yield* events
      .readByCommandId({ commandId: accepted.receipt.commandId })
      .pipe(Stream.runCollect);
    expect(committed.map(({ event }) => event)).toEqual(
      accepted.storedEvents.map(({ event }) => event),
    );
    expect(committed.map(({ event }) => event.type)).toEqual([
      "run.updated",
      "run-attempt.created",
      "node.updated",
    ]);
    return { storedEffect: outbox.get("effect:failed-start").pipe(Effect.map(Option.getOrThrow)) };
  });

effectIt.effect(
  "settles an exhausted start effect without claiming an external turn stopped",
  () => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const projection = harness.projection();
    const previousAttempt = {
      ...projection.attempts[0]!,
      id: RunAttemptId.make("superseded-attempt"),
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
    };
    const externalTurn = {
      id: ProviderTurnId.make("still-running-provider-turn"),
      providerThreadId: projection.providerThreads[0]!.id,
      nodeId: previousAttempt.rootNodeId,
      runAttemptId: previousAttempt.id,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    harness.setProjection({
      ...projection,
      attempts: [
        previousAttempt,
        { ...projection.attempts[0]!, attemptOrdinal: 2, reason: "steering_restart" },
      ],
      providerTurns: [externalTurn],
    });

    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness);
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 1 });
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.events).toEqual([]);

      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().attempts.at(-1)).toMatchObject({
        status: "failed",
        startedAt: null,
      });
      expect(harness.projection().nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          title: "Turn failed to start",
          failure: {
            class: "unknown",
            message: UNCONFIRMED_START_MESSAGE,
          },
        },
      ]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().providerTurns).toEqual([externalTurn]);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect.each([
  {
    name: "an unreadable continuity check waits",
    hold: "start_wait:continuity",
    admission: Effect.fail(
      Object.defineProperty(new GoalContinuityError({ reason: "unavailable" }), "cause", {
        value: new SqlError.SqlError({
          reason: SqlError.classifySqliteError(
            new SqliteReaderAdmissionError({ reason: "queue-timeout" }),
          ),
        }),
      }),
    ),
  },
  {
    name: "a goal delivery nobody can confirm needs the user",
    hold: "start_held:goal",
    admission: Effect.succeed({
      outcome: "hold",
      reason: "delivery_unknown",
      current: null,
      gate: {
        outcome: "hold",
        reason: "delivery_unknown",
        fenceRevision: "9",
        deliveryIds: ["original-delivery"],
      },
    } as const),
  },
] as const)("keeps an unsent message queued: $name", ({ hold, admission }) =>
  Effect.gen(function* () {
    for (const sender of ["user", "schedule", "subagent", "notice"] as const) {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        continuityRead: () => admission,
        ...(sender === "schedule" ? { scheduledTaskId: ScheduledTaskId.make("nightly") } : {}),
      });
      const original = harness.projection();
      if (sender === "subagent")
        harness.setProjection({
          ...original,
          thread: {
            ...original.thread,
            lineage: { ...original.thread.lineage, relationshipToParent: "subagent" },
          },
        });
      if (sender === "notice")
        harness.setProjection({
          ...original,
          messages: original.messages.map((message) => ({
            ...message,
            notification: {
              source: { kind: "delegated_task", taskIds: [] },
              outcome: "completed",
              summary: "A task finished.",
            },
          })),
        });
      yield* harness.start;
      const run = harness.projection().runs.at(-1);
      expect(harness.open).not.toHaveBeenCalled();
      // A parent, a schedule or a notice's own sender hears of the failure at once.
      if (sender !== "user") {
        expect(run?.status).toBe("failed");
        continue;
      }
      expect(run).toMatchObject({ status: "queued", queueHeld: true, startedAt: null });
      expect(harness.projection().turnItems.some((item) => item.type === "error")).toBe(false);
      expect(harness.writeIfRunCurrent.mock.lastCall?.[0].queueHold?.reason).toBe(hold);
    }
  }),
);

effectIt.effect.each([
  { refusal: "work_may_continue", neverTried: true, hold: "start_wait:subagents" },
  { refusal: "exit_unprovable", neverTried: true, hold: "start_wait:exit" },
  { refusal: "source_replaced", neverTried: true, hold: undefined },
  { refusal: "work_may_continue", neverTried: false, hold: undefined },
] as const)(
  "a switch its source refused waits for the source: $refusal, never tried $neverTried",
  ({ refusal, neverTried, hold }) => {
    const harness = makeLocalCommandHarness({ text: "Continue" });
    const run = harness.projection().runs.at(-1)!;
    const cause = new ProviderTransferRefused({
      providerSessionId: ProviderSessionId.make("source-session"),
      reason: refusal,
    });
    return Effect.gen(function* () {
      const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      yield* service.failStartingRun({
        threadId: run.threadId,
        runId: run.id,
        attemptId: run.activeAttemptId!,
        rootNodeId: run.rootNodeId!,
        message: "Generic text.",
        cause: new Error("The detach failed.", { cause }),
        neverTried,
      });
      const settled = harness.projection().runs.at(-1);
      if (hold === undefined) {
        expect(settled?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          { type: "error", failure: { message: cause.message } },
        ]);
        return;
      }
      expect(settled).toMatchObject({ id: run.id, status: "queued", queueHeld: true });
      expect(harness.projection().turnItems).toEqual([]);
      expect(harness.writeIfRunCurrent.mock.lastCall?.[0].queueHold?.reason).toBe(hold);
    }).pipe(Effect.provide(harness.layer));
  },
);

effectIt.effect("retries a failed settlement past the start budget until it is persisted", () => {
  const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
  harness.writeIfRunCurrent.mockImplementationOnce(({ events }) =>
    Effect.fail(
      new EventSink.EventSinkWriteError({
        eventCount: events.length,
        cause: "storage unavailable",
      }),
    ),
  );

  return Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const { storedEffect } = yield* enqueueStart(harness);
    yield* worker.drain();
    yield* TestClock.adjust("100 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 2 });
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);

    yield* TestClock.adjust("200 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 3 });
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toHaveLength(1);
  }).pipe(Effect.provide(layerStartEffectWorker(harness)));
});

effectIt.effect.each(["interrupt", "start"] as const)(
  "keeps a failed restart %s separate from starting-run settlement",
  (stage) => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const projection = harness.projection();
    const run = projection.runs.at(-1)!;
    const providerTurnId = ProviderTurnId.make("restart-interrupted-turn");
    const interruptedAttemptId = RunAttemptId.make("restart-interrupted-attempt");
    const oldRootId = NodeId.make("restart-interrupted-root");
    const oldAttempt = {
      ...projection.attempts[0]!,
      id: interruptedAttemptId,
      rootNodeId: oldRootId,
      providerTurnId,
      status: "running" as const,
      startedAt: projection.updatedAt,
    };
    const oldTurn = {
      id: providerTurnId,
      providerThreadId: run.providerThreadId!,
      nodeId: oldRootId,
      runAttemptId: interruptedAttemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    harness.setProjection({
      ...projection,
      attempts: [
        oldAttempt,
        { ...projection.attempts[0]!, attemptOrdinal: 2, reason: "steering_restart" },
      ],
      nodes: [
        ...projection.nodes,
        { ...projection.nodes[0]!, id: oldRootId, rootNodeId: oldRootId, status: "running" },
      ],
      providerTurns: [oldTurn],
    });
    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness, {
        type: "provider-turn.restart",
        runId: run.id,
        providerSessionId: ProviderSessionId.make("restart-interrupted-session"),
        providerThreadId: projection.providerThreads[0]!.id,
        providerTurnId,
        interruptedAttemptId,
      });
      expect(yield* worker.drain()).toBe(1);
      yield* TestClock.adjust("100 millis");
      if (stage === "interrupt") {
        // The retained restart owner holds an uncertain native interrupt instead
        // of resending it. Only replacement state fails; the old producer remains.
        expect(yield* worker.drain()).toBe(0);
        expect(yield* storedEffect).toMatchObject({ status: "failed", attemptCount: 1 });
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            title: "Provider restart could not finish",
            failure: { retryable: false },
          },
        ]);
        expect(harness.projection().providerTurns).toEqual([oldTurn]);
        expect(
          harness.projection().attempts.find((attempt) => attempt.id === oldAttempt.id),
        ).toEqual(oldAttempt);
        expect(yield* harness.assertRestartAdmission.pipe(Effect.flip)).toBeInstanceOf(
          RestartPreparation.RestartThreadHeld,
        );
        yield* TestClock.adjust("200 millis");
        expect(yield* worker.drain()).toBe(0);
        expect(yield* storedEffect).toMatchObject({ status: "failed", attemptCount: 1 });
        expect(yield* harness.assertRestartAdmission.pipe(Effect.flip)).toMatchObject({
          stage: "interrupt",
        });
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      } else {
        expect(yield* worker.drain()).toBe(1);
        expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          { type: "error", title: "Turn failed to start" },
        ]);
      }
    }).pipe(
      Effect.provide(
        layerStartEffectWorker(harness, {
          interruptAndAwaitTerminal: () =>
            stage === "interrupt"
              ? Effect.fail(
                  new ProviderTurnControlService.ProviderTurnControlError({
                    threadId: run.threadId,
                    operation: "restart",
                    providerTurnId,
                    cause: "provider interrupt failed",
                  }),
                )
              : Effect.gen(function* () {
                  if (
                    harness.projection().providerTurns.find((turn) => turn.id === providerTurnId)
                      ?.status === "interrupted"
                  )
                    return;
                  const occurredAt = yield* DateTime.now;
                  yield* harness
                    .writeWorkerEvents({
                      events: [
                        {
                          id: EventId.make("restart-interrupt:turn"),
                          threadId: run.threadId,
                          occurredAt,
                          type: "provider-turn.updated",
                          payload: { ...oldTurn, status: "interrupted", completedAt: occurredAt },
                        },
                        {
                          id: EventId.make("restart-interrupt:attempt"),
                          threadId: run.threadId,
                          occurredAt,
                          type: "run-attempt.updated",
                          payload: { ...oldAttempt, status: "superseded", completedAt: occurredAt },
                        },
                      ],
                    })
                    .pipe(
                      // The real control service reports a failed terminal write as its own error.
                      Effect.mapError(
                        (cause) =>
                          new ProviderTurnControlService.ProviderTurnControlError({
                            threadId: run.threadId,
                            operation: "restart",
                            providerTurnId,
                            cause,
                          }),
                      ),
                    );
                }),
        }),
      ),
    );
  },
);

effectIt.effect.each(["Stop", "a replacement attempt"] as const)(
  "does not overwrite %s committed during the final start failure write",
  (change) => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    let protectedProjection = harness.projection();
    harness.writeIfRunCurrent.mockImplementationOnce((input) =>
      Effect.suspend(() => {
        const projection = harness.projection();
        if (change === "Stop") harness.interruptRun();
        else {
          harness.setProjection({
            ...projection,
            runs: projection.runs.map((run) => ({
              ...run,
              activeAttemptId: RunAttemptId.make("replacement-attempt"),
              rootNodeId: NodeId.make("replacement-root"),
            })),
          });
        }
        protectedProjection = harness.projection();
        return write(input);
      }),
    );

    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness);
      yield* worker.drain();
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.projection()).toEqual(protectedProjection);
      expect(harness.events).toEqual([]);
      expect(yield* storedEffect).toMatchObject({ status: "succeeded" });
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect("preserves a replacement committed after the final pre-running start read", () => {
  const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
  const read = harness.getTurnStartContext.getMockImplementation()!;
  let reads = 0;
  let replacement: OrchestrationV2ThreadProjection;
  harness.getTurnStartContext.mockImplementation(() =>
    Effect.suspend(() => {
      const snapshot = read();
      reads++;
      if (reads === 2) {
        const projection = harness.projection();
        const attemptId = RunAttemptId.make("replacement-before-fallback");
        const rootNodeId = NodeId.make("replacement-root-before-fallback");
        replacement = {
          ...projection,
          runs: projection.runs.map((run) => ({ ...run, activeAttemptId: attemptId, rootNodeId })),
          attempts: [
            ...projection.attempts,
            { ...projection.attempts[0]!, id: attemptId, rootNodeId },
          ],
          nodes: [...projection.nodes, { ...projection.nodes[0]!, id: rootNodeId }],
        };
        harness.setProjection(replacement);
      }
      return snapshot;
    }),
  );
  return Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const { storedEffect } = yield* enqueueStart(harness);
    yield* worker.drain();
    yield* TestClock.adjust("100 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(harness.projection()).toEqual(replacement!);
    expect(harness.events).toEqual([]);
    expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
  }).pipe(Effect.provide(layerStartEffectWorker(harness)));
});

effectIt.effect("preserves a replacement committed before exhausted start settlement reads", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    harness.getRuntimeRecoveryProjection.mockImplementation(() =>
      Effect.succeed(harness.projection()),
    );
    harness.getRun.mockImplementation((_threadId, id) =>
      Effect.succeed(harness.projection().runs.find((candidate) => candidate.id === id)),
    );
    const projection = harness.projection();
    const run = projection.runs[0]!;
    const replacementAttemptId = RunAttemptId.make("replacement-before-settlement");
    const replacementRootId = NodeId.make("replacement-root-before-settlement");
    const providerTurn = {
      id: ProviderTurnId.make("old-start-provider-turn"),
      providerThreadId: run.providerThreadId!,
      nodeId: run.rootNodeId!,
      runAttemptId: run.activeAttemptId!,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    const turnIngested = yield* Deferred.make<void>();
    const storageFailure = new EventSink.EventSinkWriteError({
      eventCount: 5,
      cause: "terminal-write ownership query unavailable",
    });
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    harness.writeIfRunCurrent.mockImplementation((input) =>
      input.expectedStatus === "running" ? Effect.fail(storageFailure) : write(input),
    );
    harness.open.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderSessionManager.ProviderSessionOpenError({
          instanceId: harness.newInstanceId,
          providerSessionId: projection.providerThreads[0]!.providerSessionId!,
          cause: "transient session failure",
        }),
      ),
    );
    const executionLayer = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadViewers.layer,
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            consumeProviderEvents: (source, process, after) =>
              source.pipe(
                Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                Stream.takeUntil(Boolean),
                Stream.runDrain,
              ),
            writeIfRunCurrent: harness.writeIfRunCurrent,
          }),
          layerIdAllocator,
          NodeServices.layer,
          layerDelegateLaunches,
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: () =>
              Effect.sync(() => {
                harness.setProjection({ ...harness.projection(), providerTurns: [providerTurn] });
              }).pipe(Effect.andThen(Deferred.succeed(turnIngested, undefined)), Effect.as([])),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    let protectedProjection = projection;
    let escapedStartError: RunExecutionService.RunExecutionServiceV2Error | undefined;
    return yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      harness.startRootRun.mockImplementation((input) =>
        Effect.gen(function* () {
          const execution = yield* RunExecutionService.RunExecutionServiceV2;
          yield* execution.startRootRun({
            ...input,
            session: {
              ...input.session,
              events: Stream.concat(
                Stream.succeed({
                  type: "provider_turn.updated" as const,
                  driver: input.providerThread.driver,
                  threadId: run.threadId,
                  providerTurn,
                }),
                Stream.never,
              ),
              startTurn: () =>
                Effect.gen(function* () {
                  yield* Deferred.await(turnIngested);
                  const current = harness.projection();
                  expect(current.runs[0]?.status).toBe("running");
                  // Steering commits a new attempt while the original start still owns the lane.
                  harness.setProjection({
                    ...current,
                    runs: [
                      {
                        ...current.runs[0]!,
                        status: "starting",
                        activeAttemptId: replacementAttemptId,
                        rootNodeId: replacementRootId,
                      },
                    ],
                    attempts: [
                      {
                        ...current.attempts[0]!,
                        status: "superseded",
                        completedAt: current.updatedAt,
                      },
                      {
                        ...projection.attempts[0]!,
                        id: replacementAttemptId,
                        rootNodeId: replacementRootId,
                        attemptOrdinal: 2,
                        reason: "steering_restart",
                      },
                    ],
                    nodes: [
                      {
                        ...current.nodes[0]!,
                        status: "interrupted",
                        completedAt: current.updatedAt,
                      },
                      {
                        ...projection.nodes[0]!,
                        id: replacementRootId,
                        rootNodeId: replacementRootId,
                      },
                    ],
                  });
                  protectedProjection = harness.projection();
                  const accepted = yield* harness
                    .commitWorkerEffect({
                      id: "effect:replacement-restart",
                      commandId: CommandId.make("command:replacement-restart"),
                      request: {
                        type: "provider-turn.restart",
                        runId: run.id,
                        providerSessionId: input.providerSessionId,
                        providerThreadId: run.providerThreadId!,
                        providerTurnId: providerTurn.id,
                        interruptedAttemptId: input.attemptId,
                      },
                    })
                    .pipe(Effect.orDie);
                  expect(accepted.receipt.status).toBe("accepted");
                  return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: input.session.driver,
                    threadId: run.threadId,
                    providerThreadId: run.providerThreadId!,
                    runId: run.id,
                    cause: "provider start failed after publishing its turn",
                  });
                }),
            },
          });
        }).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              escapedStartError = error;
            }),
          ),
          Effect.provide(executionLayer.pipe(Layer.orDie)),
        ),
      );
      const { storedEffect } = yield* enqueueStart(harness);
      expect(yield* worker.drain()).toBe(1);
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain(1)).toBe(1);
      expect(escapedStartError).toMatchObject({ cause: { write: storageFailure } });
      expect(yield* outbox.get("effect:replacement-restart")).toMatchObject({
        value: { status: "pending", attemptCount: 0 },
      });
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection()).toEqual(protectedProjection);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  }),
);

effectIt.effect(
  "recovers the local or newest pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const temporary = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-recreate-repo-" });
      const root = yield* fileSystem.realPath(temporary);
      const workspaceRoot = path.join(root, "project");
      const originRoot = path.join(root, "origin.git");
      const publishRoot = path.join(root, "publish.git");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.worktreeRecovery", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const branchConfig = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      const newerTip = yield* git(workspaceRoot, [
        "commit-tree",
        `${threadTip}^{tree}`,
        "-p",
        threadTip,
        "-m",
        "newer thread tip",
      ]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "project.txt"),
        "new project code",
      );
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      expect(projectTip).not.toBe(threadTip);
      // Tags must neither hide the thread branch nor select a different recovery tip.
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);

      const expectedTips = {
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        // A failed removal can leave the folder behind with only dependencies inside.
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        "pushed-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        // Deleting the branch also deletes its pushRemote override.
        "pushed-branch-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        "pushed-newer-primary": {
          tip: newerTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-detached": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-sole-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/upstream/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      } as const;
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const scenario of Object.keys(expectedTips) as Array<keyof typeof expectedTips>) {
        const expected = expectedTips[scenario];
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${baseTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-branch-push-remote") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["config", "branch.feature/restore.pushRemote", "publish"]);
        }
        if (scenario === "pushed-newer-primary") {
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `${newerTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["remote", "remove", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `+${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed-detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          expect(yield* git(workspaceRoot, ["branch", "--show-current"])).toBe("");
        }
        if (scenario === "pushed-sole-remote") {
          yield* git(workspaceRoot, ["remote", "rename", "origin", "upstream"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["remote", "rename", "upstream", "origin"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "detached-no-remote") {
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        yield* fileSystem.remove(worktreePath, { recursive: true });
        if (scenario !== "retained" && scenario !== "leftover") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        // Logical fallback owns a leftover-only folder. A wholly missing managed
        // path instead requires the exact stale registration or retirement receipt.
        yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
          recursive: true,
        });
        const harness = makeLocalCommandHarness({
          text: "Continue",
          workspaceRoot,
          worktreePath,
          worktreesDir,
          fileSystem,
          gitWorkflow,
          failReadsAfterRunning: true,
        });
        const open = harness.open.getMockImplementation()!;
        harness.open.mockImplementation((openInput) =>
          Effect.gen(function* () {
            expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
            expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(expected.tip);
            for (const file of ["thread.txt", "project.txt"]) {
              expect(yield* fileSystem.exists(path.join(worktreePath, file))).toBe(
                file === expected.file,
              );
            }
            expect(yield* branchConfig("merge")).toBe(
              expected.upstream === null ? "" : "refs/heads/feature/restore",
            );
            if (expected.upstream !== null) {
              expect(
                yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
              ).toBe(expected.upstream);
            }
            expect(yield* branchConfig("t3-merge-base")).toBe(expected.base);
            return yield* open(openInput);
          }).pipe(Effect.orDie),
        );

        yield* harness.start;

        expect(harness.open).toHaveBeenCalledOnce();
        expect(harness.startRootRun).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
          }),
        );
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
      }
    }).pipe(Effect.scoped, Effect.provide(ProviderTurnStartTestkit.layerRealGit)),
);

effectIt.effect.each<{
  async: boolean;
  exitCode: number | null;
  replaced: boolean;
  clearFails?: boolean;
}>([
  { async: false, exitCode: 0, replaced: false },
  { async: false, exitCode: 1, replaced: false },
  { async: true, exitCode: 0, replaced: false },
  { async: false, exitCode: 0, replaced: true },
  { async: false, exitCode: 0, replaced: false, clearFails: true },
])(
  "restored setup async=$async exit=$exitCode replaced=$replaced clearFails=$clearFails",
  (input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-restore-setup-",
      });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
      const setupStarted = yield* Deferred.make<void>();
      const setupDone =
        yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
      const completionObserved = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        fileSystem,
        failReadsAfterRunning: true,
        runSetup: () =>
          withWorkspaceLease(worktreePath, Deferred.succeed(setupStarted, undefined)).pipe(
            Effect.as({
              status: "started",
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup-test",
              cwd: worktreePath,
              async: input.async,
              writeCompletion: Effect.void,
              completion: Deferred.await(setupDone).pipe(
                Effect.tap(() => Deferred.succeed(completionObserved, undefined)),
              ),
            }),
          ),
      });
      harness.createWorktree.mockImplementation(() =>
        initializeTestCheckout(fileSystem, worktreePath).pipe(Effect.as({} as never), Effect.orDie),
      );
      // A marker left behind would rerun setup on the retried start instead of opening the provider.
      if (input.clearFails === true)
        harness.setupDone.mockImplementation(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
            }),
          ),
        );

      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(setupStarted).pipe(
        Effect.raceFirst(
          Fiber.join(startup).pipe(
            Effect.andThen(Deferred.isDone(setupStarted)),
            Effect.tap((started) => Effect.sync(() => expect(started).toBe(true))),
            Effect.asVoid,
          ),
        ),
      );
      const replacementAttempt = RunAttemptId.make("replacement-while-reentering-start");
      if (input.replaced) {
        // Jones: upstream re-enters the start after setup through its turn-start read, not a
        // fresh runStart. The replacement lands on that read, after the admission check.
        const read = harness.getTurnStartContext.getMockImplementation()!;
        let readsAfterSetup = 0;
        harness.getTurnStartContext.mockImplementation(() =>
          Effect.gen(function* () {
            const current = harness.projection();
            const reentry = (yield* Deferred.isDone(completionObserved)) && ++readsAfterSetup === 2;
            if (reentry && current.runs.at(-1)?.activeAttemptId !== replacementAttempt) {
              harness.setProjection({
                ...current,
                runs: current.runs.map((run) => ({
                  ...run,
                  activeAttemptId: replacementAttempt,
                })),
                attempts: [
                  ...current.attempts,
                  { ...current.attempts[0]!, id: replacementAttempt },
                ],
              });
            }
            return yield* read();
          }),
        );
      }
      if (input.async) yield* Fiber.join(startup);
      else expect(harness.open).not.toHaveBeenCalled();
      if (input.exitCode === null) {
        yield* Fiber.interrupt(startup);
      } else {
        yield* Deferred.succeed(setupDone, { exitCode: input.exitCode, durationMs: 0 });
        yield* Deferred.await(completionObserved);
        yield* Fiber.join(startup);
      }

      if (input.replaced) {
        expect(harness.projection().runs.at(-1)).toMatchObject({
          status: "starting",
          activeAttemptId: replacementAttempt,
        });
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        return;
      }
      // Setup stays pending unless it succeeds, so a failed or stopped one runs on the next send.
      expect(harness.markSetupPending).toHaveBeenCalledWith(worktreePath);
      const scriptFailed = !input.async && input.exitCode !== 0;
      const failed = scriptFailed || input.clearFails === true;
      expect(harness.setupDone).toHaveBeenCalledTimes(scriptFailed ? 0 : 1);
      expect(harness.open).toHaveBeenCalledTimes(failed ? 0 : 1);
      if (input.exitCode === null) return;
      expect(harness.projection().runs.at(-1)?.status).toBe(failed ? "failed" : "running");
      if (scriptFailed) {
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            title: "Couldn't set up restored workspace",
            failure: {
              message: `Setup script exited with ${input.exitCode} in '${worktreePath}'.`,
            },
          },
        ]);
      } else if (failed) {
        expect(harness.projection().turnItems).toMatchObject([
          { type: "error", title: "Couldn't set up restored workspace" },
        ]);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect("runs setup for a worktree a send recreated before dispatch", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sent-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* initializeTestCheckout(fileSystem, worktreePath);
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      fileSystem,
      failReadsAfterRunning: true,
      recreatedBeforeDispatch: true,
      runSetup,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(runSetup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ worktreePath }));
    expect(harness.open).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "preserves recreation interrupts and retries, then fails the final attempt before provider start",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-recreate-failure-",
      });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const seedLeftovers = fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
        recursive: true,
      });
      yield* seedLeftovers;
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementationOnce(() => Effect.interrupt);
      harness.createWorktree.mockImplementation(() =>
        Effect.fail(
          new GitCommandError({
            operation: "worktree-add",
            command: "git worktree add",
            cwd: "/tmp/native-account-project",
            detail: "fatal: private git diagnostic",
          }),
        ),
      );

      const interrupted = yield* Effect.exit(harness.start);
      expect(interrupted._tag).toBe("Failure");
      if (interrupted._tag === "Failure")
        expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* seedLeftovers;
      const retry = yield* Effect.result(harness.startWithRetry);
      expect(retry).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderTurnStartError" } });
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* seedLeftovers;
      yield* harness.start;
      expect(harness.createWorktree).toHaveBeenCalledTimes(3);
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          failure: {
            message: `Could not recreate the worktree for branch 'feature/restore' at ${worktreePath}.`,
          },
        },
      ]);
      expect(JSON.stringify(harness.events)).not.toContain("private git diagnostic");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect.each([
  { contextRun: "current" },
  { contextRun: "failed", switchedProvider: true },
] as const)(
  "a resume that carries pending context asks a provider without native resume to continue: %j",
  (sideChat) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        nativeResumeUnsupported: true,
        sideChat,
      });
      yield* harness.start;
      expect(harness.settledRuns).toEqual([]);
      expect(harness.resumeTurn).not.toHaveBeenCalled();
      expect(harness.startRootRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ resume: false }),
      );
      expect(harness.startTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          providerThread: expect.objectContaining({
            nativeThreadRef: expect.objectContaining({ nativeId: "side-chat-native" }),
          }),
          revalidateStartAdmission: expect.anything(),
          message: expect.objectContaining({
            text: withInlineContext("SIDE_CHAT_CONTEXT", "Continue where you left off."),
          }),
        }),
      );
    }),
);

effectIt.effect.each([
  { contextRun: "current", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "failed", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "", unsentResume: true },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    acceptedResume: true,
  },
  {
    contextRun: "current",
    threadRuntimeMode: "approval-required",
    runtimeMode: "approval-required",
    context: "SIDE_CHAT_CONTEXT",
  },
] as const)(
  "sends side chat context inline once, for the first turn that reaches the provider: %j",
  ({ runtimeMode, context, ...sideChat }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat,
      });

      const originalDelivery = harness.projection().contextHandoffs[0]?.delivery;
      if ("repeatedResume" in sideChat) {
        yield* harness.start.pipe(Effect.exit);
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startTurn).not.toHaveBeenCalled();
        expect(harness.projection().contextHandoffs[0]?.delivery).toEqual(originalDelivery);
        return;
      }
      yield* harness.start;

      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ runtimeMode }) }),
      );
      const resendsOriginal =
        "unsentResume" in sideChat &&
        (!("acceptedResume" in sideChat) || "restartedResume" in sideChat);
      expect(harness.resumeTurn).toHaveBeenCalledTimes(resendsOriginal ? 0 : 1);
      expect(harness.startTurn.mock.calls.map(([turn]) => turn.message.text)).toEqual([
        resendsOriginal ? withInlineContext(context, "Original request") : "",
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].resume === true).toBe(!resendsOriginal);
      if (!resendsOriginal) {
        expect(harness.projection().contextHandoffs[0]?.delivery).toEqual(originalDelivery);
        return;
      }
      expect(harness.projection().contextHandoffs).toMatchObject([
        {
          id: "side-chat-context",
          toProviderThreadId: "new-provider-thread",
          delivery: { nativeThreadId: "side-chat-native", status: "inline" },
        },
      ]);
    }),
);

effectIt.effect.each(
  (
    [
      { goalDriver: "opencode", nativeGoals: false },
      { goalDriver: "opencode", nativeGoals: true },
      { goalDriver: "antigravity", nativeGoals: false },
      { goalDriver: "antigravity", nativeGoals: true },
    ] as const
  ).flatMap((choice) => [
    { ...choice, resuming: false },
    { ...choice, resuming: true },
  ]),
)(
  "$goalDriver goal prompts go verbatim whether or not goals are native: $nativeGoals, resuming: $resuming",
  ({ goalDriver, nativeGoals, resuming }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: resuming ? "" : "/goal all tests pass",
        manualContinuation: resuming,
        goalDriver,
        nativeGoals,
        sideChat: { contextRun: "failed", switchedProvider: true, unsentResume: resuming },
      });
      if (resuming) {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          messages: projection.messages.map((message) =>
            message.id === "original-unsent-message"
              ? { ...message, text: "/goal all tests pass" }
              : message,
          ),
        });
      }
      harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
      yield* harness.start;
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("/goal all tests pass");
    }),
);

effectIt.effect.each(["before-start", "during-fork", "during-fork-without-proof"] as const)(
  "requires evidence before recovering a planned native fork after parent rollback %s",
  (rollback) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue from the selected turn",
        sideChat: {
          contextRun: "current",
          nativeForkFrom: "idle",
          sourceRolledBack: rollback === "before-start",
        },
      });
      const parentThreadId = ThreadId.make("side-chat-parent");
      let parent = {
        ...harness.projection(),
        ...(yield* harness.getThreadRecords(parentThreadId, [
          "runs",
          "attempts",
          "providerThreads",
          "providerTurns",
          "turnItems",
        ])),
      };
      const selectedRun = parent.runs[0]!;
      const earlierRun = {
        ...selectedRun,
        id: RunId.make("side-chat-kept-run"),
        ordinal: 1,
        activeAttemptId: null,
        status: "completed" as const,
      };
      const items = [earlierRun, selectedRun].map((sourceRun, ordinal) => ({
        type: "user_message" as const,
        id: TurnItemId.make(`parent-item-${ordinal}`),
        threadId: parentThreadId,
        runId: sourceRun.id,
        nodeId: null,
        providerThreadId: sourceRun.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: parent.updatedAt,
        completedAt: parent.updatedAt,
        updatedAt: parent.updatedAt,
        createdBy: "user" as const,
        creationSource: "server" as const,
        messageId: MessageId.make(`parent-message-${ordinal}`),
        text: ordinal === 0 ? "KEPT_HISTORY" : "ROLLED_BACK_HISTORY",
        inputIntent: "turn_start" as const,
        attachments: [],
      }));
      parent = {
        ...parent,
        runs: [
          earlierRun,
          ...parent.runs.map((sourceRun) => ({ ...sourceRun, ordinal: sourceRun.ordinal + 1 })),
        ],
        turnItems: items,
      };
      harness.getThreadRecords.mockImplementation((id) =>
        Effect.succeed(id === parentThreadId ? parent : harness.projection()),
      );
      harness.forkThread.mockImplementation(({ sourceProviderThread }) =>
        Effect.sync(() => {
          parent = {
            ...parent,
            runs: parent.runs.map((sourceRun) =>
              sourceRun.id === selectedRun.id ? { ...sourceRun, status: "rolled_back" } : sourceRun,
            ),
          };
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: sourceProviderThread.driver,
                providerThreadId: sourceProviderThread.id,
                ...(rollback === "during-fork"
                  ? { unappliedSourceNativeId: sourceProviderThread.nativeThreadRef!.nativeId! }
                  : {}),
                cause: "Selected native turn was removed by rollback",
              }),
            ),
          ),
        ),
      );

      yield* harness.start;

      expect(harness.forkThread).toHaveBeenCalledTimes(rollback === "before-start" ? 0 : 1);
      if (rollback === "during-fork-without-proof") {
        expect(harness.projection().contextTransfers).toMatchObject([
          { id: "side-chat-fork", status: "pending" },
        ]);
        expect(harness.settledRuns).toEqual(["failed"]);
        expect(harness.prepareProviderHandoff).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.startTurn).not.toHaveBeenCalled();
        return;
      }
      expect(harness.projection().contextTransfers).toMatchObject([
        { id: "side-chat-fork", status: "resolved_portable" },
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain("PARENT_HISTORY");
      expect(harness.projection().providerThreads[0]?.handoffIds).toEqual([
        "side-chat-fork-context",
      ]);
      expect(harness.settledRuns).toEqual([]);
      // Jones: POLICY — upstream keeps a side chat's inherited parent runs after a parent
      // rewind, so the rolled-back run the side chat was opened from stays in its handoff.
      expect(
        harness.prepareProviderHandoff.mock.calls[0]?.[0].items.map((item) => item.id),
      ).toEqual(items.map((item) => item.id));
    }),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const worktreePath = path.join(workspaceRoot, "project", "worktree");
      yield* initializeTestCheckout(fileSystem, worktreePath);
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        worktreesDir: workspaceRoot,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        initializeTestCheckout(fileSystem, worktreePath).pipe(Effect.as({} as never), Effect.orDie),
      );
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation((openInput) =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open(openInput);
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          else {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          if (order === "cleanup-first") {
            // A partial removal leaves only dependencies, which logical recovery can replace.
            yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
              recursive: true,
            });
          }
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          { cwd: "/tmp/native-account-project", refName: "feature/restore", path: worktreePath },
          expect.anything(),
        );
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
// The filesystem is synchronous so the turn start either reaches the provider or parks on the
// lease before the restore is released; realPath models the symlink alias and missing worktrees.
effectIt.effect.each([
  {
    overlap: "a project-root thread during a restore of the project checkout",
    restorePath: "/tmp/native-account-project",
    worktreePath: undefined,
    realPaths: {},
    missing: [],
  },
  {
    overlap: "a directory inside the restoring checkout",
    restorePath: "/tmp/restore-overlap/checkout",
    worktreePath: "/tmp/restore-overlap/checkout/packages/app",
    realPaths: {},
    missing: [],
  },
] as const)(
  "does not start provider work in $overlap until the restore finishes",
  ({ restorePath, worktreePath, realPaths, missing }) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const releaseRestore = yield* Deferred.make<void>();
      const restoreEntered = yield* Deferred.make<void>();
      const fileSystem = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        realPath: (candidate) =>
          (missing as ReadonlyArray<string>).includes(candidate)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: candidate,
                }),
              )
            : Effect.succeed((realPaths as Record<string, string>)[candidate] ?? candidate),
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        ...(worktreePath === undefined ? {} : { worktreePath }),
        fileSystem,
        failReadsAfterRunning: true,
      });
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation((openInput) =>
        Effect.sync(() => order.push("provider session opened")).pipe(
          Effect.andThen(open(openInput)),
        ),
      );
      // The reservation CheckpointRollbackServiceV2.execute holds around its
      // isolation check, provider rollback, and git restore of `restorePath`.
      const restore = yield* withCheckpointRestoreReservation(
        fileSystem,
        yield* Path.Path,
        restorePath,
        Deferred.succeed(restoreEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
          Effect.andThen(Effect.sync(() => order.push("checkpoint files restored"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* Fiber.join(startup);
      expect(order).toEqual(["checkpoint files restored", "provider session opened"]);
    }).pipe(Effect.provide(Path.layer)),
);

for (const [reason, code] of [
  ["runtime_use_prior_outcome_unknown_no_replay", "runtime_use_prior_outcome_unknown_no_replay"],
  ["runtime_use_PRIVATE_DIAGNOSTIC_MARKER", "runtime_use_unclassified"],
] as const) {
  effectIt.effect(`retains safe start diagnostics for ${code}`, () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new RuntimeUseError({
          reason,
          cause: { detail: "PRIVATE_DIAGNOSTIC_MARKER", reason },
        }),
      });

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("failed");
      expect(projection.attempts[0]?.status).toBe("failed");
      expect(projection.turnItems).toHaveLength(1);
      expect(projection.turnItems[0]).toMatchObject({
        type: "error",
        status: "failed",
        title: "Provider session failed to open",
        failure: {
          class: "provider_error",
          message: `A runtime safety check blocked provider startup (${code}).`,
          code,
        },
      });
      expect(JSON.stringify(projection.turnItems)).not.toContain("PRIVATE_DIAGNOSTIC_MARKER");
    }),
  );
}

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", previousMessages });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "Start a conversation before compacting this thread.",
            },
          },
        ]);
      }),
  );
}

// A missing projected goal does not establish that the native conversation is disposable.
for (const cause of [new Error("native resume failed"), new Error("")]) {
  effectIt.effect(`retains the Codex native identity after resume failure: ${cause.message}`, () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        resumeFailure: new ProviderAdapter.ProviderAdapterResumeThreadError({
          driver: ProviderDriverKind.make("codex"),
          providerSessionId: ProviderSessionId.make("new-provider-session"),
          providerThreadId: ProviderThreadId.make("new-provider-thread"),
          cause,
        }),
      });
      yield* harness.start;
      expect(harness.fallbackEnsureThread).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().providerThreads.at(-1)?.nativeThreadRef?.nativeId).toBe(
        "native-resume-thread",
      );
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().contextHandoffs).toEqual([]);
    }),
  );
}

effectIt.effect.each(["matching native history", "different native history"] as const)(
  "Resume replays a dropped prompt only from %s",
  (history) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat: { contextRun: "delivered", unsentResume: true, acceptedResume: true },
        resumeDisposition: "native_resume",
      });
      const projection = harness.projection();
      const current = projection.runs.at(-1)!;
      const source = projection.runs.find((run) => run.id === current.manualContinuationOfRunId)!;
      const [priorTurn] = projection.providerTurns;
      const providerThread = projection.providerThreads.find(
        (row) => row.id === current.providerThreadId,
      )!;
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) =>
          run === source
            ? {
                ...run,
                activeAttemptId: priorTurn!.runAttemptId,
                providerThreadId: providerThread.id,
              }
            : run,
        ),
        providerTurns: [
          {
            ...priorTurn!,
            providerThreadId: providerThread.id,
            nativeThreadRef: {
              driver: providerThread.driver,
              nativeId: history === "matching native history" ? "side-chat-native" : "stale-fork",
              strength: "strong",
            },
            promptDropped: true,
          },
        ],
      });
      yield* harness.start;
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      if (history === "matching native history") {
        expect(harness.resumeTurn).not.toHaveBeenCalled();
        expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain("Original request");
      } else {
        expect(harness.resumeTurn).toHaveBeenCalledTimes(1);
        expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("");
      }
    }),
);

effectIt.effect(
  "production start carries original admission through Resume and refuses Stop after an adapter wait",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat: { contextRun: "delivered", acceptedResume: true },
        resumeDisposition: "native_resume",
      });
      let dispatched = 0;
      harness.startTurn.mockImplementation((input) =>
        Effect.gen(function* () {
          expect(input.revalidateStartAdmission).toBeDefined();
          expect(input.goalContinuityContext).toBeDefined();
          harness.withdrawAdmission();
          yield* input.revalidateStartAdmission!;
          dispatched++;
        }),
      );
      yield* harness.start.pipe(Effect.exit);
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      expect(dispatched).toBe(0);
    }),
);

effectIt.effect.each([true, false])(
  "production Resume holds an unknown original prefix with native resume unsupported=%s",
  (nativeResumeUnsupported) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        nativeResumeUnsupported,
        sideChat: { contextRun: "failed", unsentResume: true },
        resumeDisposition: "held",
      });
      yield* harness.start.pipe(Effect.exit);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startTurn).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([false, true])(
  "makes late Codex Resume observe exact Stop (queued: %s)",
  (queued) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat: { contextRun: "delivered", acceptedResume: true },
        resumeDisposition: "native_resume",
      });
      const observations: boolean[] = [];
      harness.resumeTurn.mockImplementation(() =>
        Effect.gen(function* () {
          const providerTurnId = ProviderTurnId.make("queued-resume-turn");
          const pendingStop = yield* CodexPendingStartStop;
          const queuedStop = (yield* CodexQueuedStartStop)?.(providerTurnId);
          const stopped = queued ? queuedStop!.wasStopped : pendingStop;
          observations.push(yield* stopped);

          const projection = harness.projection();
          const run = projection.runs.at(-1)!;
          const now = yield* DateTime.now;
          const stopping = queued
            ? { ...run, status: "running" as const }
            : { ...run, status: "interrupted" as const, completedAt: now };
          const stoppedProjection = {
            ...projection,
            runs: [...projection.runs.slice(0, -1), stopping],
            turnItems: [
              ...projection.turnItems,
              {
                id: TurnItemId.make("resume-stop-request"),
                type: "run_interrupt_request" as const,
                threadId: run.threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: queued ? providerTurnId : null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: projection.turnItems.length + 1,
                status: "completed" as const,
                title: "Interrupt requested",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                message: "Stopped by user",
              },
            ],
          };
          harness.setProjection(stoppedProjection);
          observations.push(yield* stopped);
          if (queued) {
            const otherQueuedStop = (yield* CodexQueuedStartStop)?.(
              ProviderTurnId.make("different-resume-turn"),
            );
            expect(yield* otherQueuedStop!.wasStopped).toBe(false);
            expect(yield* pendingStop).toBe(false);
          }

          harness.setProjection({
            ...stoppedProjection,
            runs: [
              ...projection.runs.slice(0, -1),
              { ...stopping, activeAttemptId: RunAttemptId.make("replacement-resume-attempt") },
            ],
          });
          observations.push(yield* stopped);
        }),
      );
      yield* harness.start;
      expect(observations).toEqual([false, true, false]);
      expect(harness.resumeTurn).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).not.toHaveBeenCalled();
    }),
);

effectIt.effect(
  "captured native failure settles the original prepared attempt without claiming unsent proof",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue" });
      yield* Effect.gen(function* () {
        const start = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const original = harness.projection().runs.at(-1)!;
        const fail = yield* start.captureStartFailure!({
          threadId: original.threadId,
          runId: original.id,
        });
        yield* fail("Original native execution lost authority.");
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
          expect.objectContaining({
            activeAttemptId: original.activeAttemptId,
            expectedStatus: "starting",
          }),
        );
        expect(harness.writeIfRunCurrent.mock.calls.at(-1)?.[0]).not.toHaveProperty(
          "startRefusalReason",
        );
        expect(harness.open).not.toHaveBeenCalled();
      }).pipe(Effect.provide(harness.layer));
    }),
);

effectIt.effect(
  "captured native failure cannot settle a replacement attempt after an authority await",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue" });
      yield* Effect.gen(function* () {
        const start = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const projection = harness.projection();
        const original = projection.runs.at(-1)!;
        const fail = yield* start.captureStartFailure!({
          threadId: original.threadId,
          runId: original.id,
        });
        const successor = RunAttemptId.make("replacement-native-attempt");
        harness.setProjection({
          ...projection,
          runs: projection.runs.map((run) =>
            run.id === original.id ? { ...run, activeAttemptId: successor } : run,
          ),
        });
        yield* fail("Old authority failed late.");
        expect(harness.projection().runs.at(-1)?.activeAttemptId).toBe(successor);
        expect(harness.projection().runs.at(-1)?.status).toBe("starting");
        expect(harness.events).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }),
);

// This harness exercises admission settlement/currentness; native closure and shared-session
// ownership are exercised by the manager's shared detach integration case.
effectIt.effect.each(["complete", "expired", "cancelled", "selection-changed"] as const)(
  "keeps a queued Claude admission pending beyond startup retries: %s",
  (outcome) =>
    Effect.gen(function* () {
      const completion = yield* Deferred.make<void, WriterRetirementError>();
      const sourceSessionId = ProviderSessionId.make("shared-codex-session");
      const sourceInstanceId = ProviderInstanceId.make("shared-codex");
      const sourceDriver = ProviderDriverKind.make("codex");
      const sourceGeneration = "shared-codex-generation";
      const detach = vi.fn(() =>
        Effect.fail(
          new WriterRetirementPendingError({
            providerSessionId: sourceSessionId,
            awaitCompletion: Deferred.await(completion),
          }),
        ),
      );
      const harness: ReturnType<typeof makeLocalCommandHarness> = makeLocalCommandHarness({
        text: "Continue on Claude",
        driver: "claudeAgent",
        nativeResume: "missing",
        switchPlan: () =>
          Effect.succeed({
            instanceChanged: true,
            modelChanged: true,
            targetProviderThreadId: null,
            releaseProviderSessionIds: [sourceSessionId],
            transition: { type: "create_with_handoff" },
          }),
        manager: {
          detach,
          captureThreadRetirement: (binding) =>
            Effect.sync(() => {
              expect(binding).toEqual(sourceBinding);
              return {
                binding: sourceBinding,
                awaitRetired: Deferred.await(completion).pipe(
                  Effect.orDie,
                  Effect.as({ binding: sourceBinding, evidence: "thread_closed" as const }),
                ),
              };
            }),
        },
      });
      const projection = harness.projection();
      const sourceThread = {
        ...projection.providerThreads[0]!,
        id: ProviderThreadId.make("shared-codex-writer"),
        driver: sourceDriver,
        providerInstanceId: sourceInstanceId,
        providerSessionId: sourceSessionId,
        nativeThreadRef: {
          driver: sourceDriver,
          nativeId: "shared-native",
          strength: "strong" as const,
        },
        runtimeIdentity: {
          ...ProviderAdapter.identityForRequest(
            ProviderAdapter.requestedRuntimeIdentity(
              { instanceId: sourceInstanceId, model: "previous" },
              sourceDriver,
            ),
            undefined,
          ),
          runtimeGeneration: sourceGeneration,
        },
      };
      const sourceBinding = ProviderAdapter.runtimeBinding(sourceThread, sourceGeneration)!;
      harness.setProjection({
        ...projection,
        providerThreads: [...projection.providerThreads, sourceThread],
        providerSessions: [
          {
            id: sourceSessionId,
            driver: sourceDriver,
            providerInstanceId: sourceInstanceId,
            status: "ready",
            cwd: "/tmp/native-account-command",
            model: "previous",
            capabilities: CodexProviderCapabilities,
            createdAt: projection.updatedAt,
            updatedAt: projection.updatedAt,
            lastError: null,
          },
        ],
      });
      const starting = yield* harness.startWithRetry.pipe(Effect.forkChild);
      // The start reads the project's folders from disk, which the test clock does not wait for.
      yield* Effect.promise(() => vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(1)));
      yield* TestClock.adjust("1 minute");
      expect(starting.pollUnsafe()).toBeUndefined();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.projection().turnItems).toEqual([]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(detach).toHaveBeenCalledTimes(1);
      if (outcome === "cancelled") {
        yield* Fiber.interrupt(starting);
        expect(harness.open).not.toHaveBeenCalled();
        expect(yield* Deferred.isDone(completion)).toBe(false);
        return;
      }
      if (outcome === "expired") {
        yield* TestClock.adjust("9 minutes");
        yield* Fiber.join(starting);
        // Nothing was sent, so the message waits in the queue for the writer's proof.
        expect(harness.projection().runs.at(-1)).toMatchObject({
          status: "queued",
          queueHeld: true,
          startedAt: null,
        });
        expect(harness.projection().turnItems).toEqual([]);
        expect(harness.open).not.toHaveBeenCalled();
        expect(detach).toHaveBeenCalledTimes(1);
        return;
      }
      if (outcome === "selection-changed") {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          runs: projection.runs.map((run) => ({
            ...run,
            modelSelection: { ...run.modelSelection, model: "changed" },
          })),
        });
      }
      yield* Deferred.succeed(completion, undefined);
      if (outcome === "selection-changed") {
        yield* Effect.exit(Fiber.join(starting));
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
      } else {
        yield* Fiber.join(starting);
        expect(harness.open).toHaveBeenCalledTimes(1);
        expect(harness.startRootRun).toHaveBeenCalledTimes(1);
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
      }
      expect(detach).toHaveBeenCalledTimes(1);
    }),
);
