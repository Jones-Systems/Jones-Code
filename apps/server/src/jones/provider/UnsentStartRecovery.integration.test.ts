/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, beforeAll, describe, it } from "@effect/vitest";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import { vi } from "vite-plus/test";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { UNCONFIRMED_PROMPT_TITLE } from "@t3tools/contracts/jones/interruptedPrompt";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { createDeterministicAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as McpScope from "../../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import * as OrchestratorMcp from "../../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as AdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { layerNoTaskFolderPlans } from "../mcp/noTaskFolderPlans.testkit.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedFolders from "../../project/ManagedProjectFolders.ts";
import * as CloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as SetupScripts from "../../project/ProjectSetupScriptRunner.ts";
import * as SetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Terminal from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as Goals from "../goals/continuity/GoalContinuity.ts";
import * as ContinuityAdmissionTestkit from "../goals/continuity/admission.testkit.ts";
import * as NativeStartAdmission from "../nativeCreation/NativeStartAdmission.ts";
import * as Control from "../orchestration/ControlAdmission.ts";
import {
  complete,
  dispatch,
  instanceId,
  providerTurn,
  read,
  readRun,
  record,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import * as Restart from "../orchestration/RestartPreparation.ts";
import { resumeMessageId } from "../orchestration/WorkspaceInterrupt.ts";
import { EVENT_LOG_PRUNED_THROUGH_PROJECTION } from "../persistence/EventLogPruneBoundary.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import * as Refusals from "../startRefusal/Store.ts";
import * as PreparedCheckout from "../workspaceLifecycle/PreparedStartCheckout.ts";
import * as RecoveryStartDenial from "./RecoveryStartDenial.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import { withActiveEffectClaim } from "../workspaceLifecycle/ActiveEffectClaim.ts";
import { CurrentRevalidation, StartAdmission } from "./StartAdmission.ts";
import * as UnattendedStartAdmission from "./UnattendedStartAdmission.ts";
import { recoveryResendEffect } from "./UnsentStartProof.ts";
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const recoveryStores = Layer.mergeAll(
  layerIdAllocatorWithRandom,
  EventStore.layer,
  EffectOutbox.layer,
  ProjectionStore.layer,
  Receipts.layer,
  Refusals.layer,
  Control.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const unattendedEnvironment = Layer.succeed(Environment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("recovery-regression")),
});
const unattendedCheckout = PreparedCheckout.layer.pipe(
  Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "unattended-checkout-" }),
  ),
  Layer.provide(unattendedEnvironment),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const recoverySink = EventSink.layer.pipe(
  Layer.provide(unattendedCheckout),
  Layer.provideMerge(recoveryStores),
);
const unattendedRecoveryLayer = Layer.mergeAll(
  ProviderRuntimeRecovery.layer,
  NativeStartAdmission.layer,
).pipe(
  Layer.provide(UnattendedStartAdmission.layer),
  Layer.provide(unattendedCheckout),
  Layer.provideMerge(
    Layer.mergeAll(
      recoverySink,
      ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      Layer.mock(Restart.RestartPreparation)({ assertThreadOpen: () => Effect.void }),
      Layer.mock(Goals.GoalContinuity)({
        context: () => {
          throw new Error("Unexpected goal continuity context in unattended recovery.");
        },
        requirementFor: () =>
          Effect.succeed({ outcome: "absent", gate: { outcome: "clear", fenceRevision: "0" } }),
      }),
      unattendedEnvironment,
      NodeServices.layer,
    ),
  ),
);

const initialTime = Date.parse("2026-11-18T15:00:00.000Z");
const parentId = ThreadId.make("prepared-release-parent");
const delegatedText = "Deliver the original prepared input";
const parentStopId = CommandId.make("prepared-release-parent-stop");
type StopTiming = "before birth" | "eventless before birth" | "MCP retry" | "after birth";

const fixtureGit = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.equal(Number(code), 0, `git ${args.join(" ")}`);
});

let preparedBaseTemplate: string;
let preparedWorktreeTemplate: string;

// Build the synthetic prepared-release repo and worktree templates once for the suite,
// and replace ProviderReplayHarness's unused fallback checkpointWorkspace with an
// isolated non-git scratch directory when no explicit files are requested.
beforeAll(() =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseRoot = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "prepared-release-base-template-" }),
    );
    yield* fixtureGit(baseRoot, "init", "-b", "main");
    yield* fixtureGit(
      baseRoot,
      "-c",
      "user.name=Recovery test",
      "-c",
      "user.email=recovery-test@example.invalid",
      "-c",
      "maintenance.auto=false",
      "commit",
      "--allow-empty",
      "-m",
      "Initial checkout",
    );
    const worktreeRoot = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "prepared-release-worktree-template-" }),
    );
    yield* fs
      .copy(path.join(baseRoot, ".git"), path.join(worktreeRoot, ".git"))
      .pipe(Effect.uninterruptible);
    yield* fixtureGit(
      worktreeRoot,
      "worktree",
      "add",
      "-b",
      "prepared-branch",
      path.join(worktreeRoot, "prepared"),
      "main",
    );
    preparedBaseTemplate = baseRoot;
    preparedWorktreeTemplate = worktreeRoot;

    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));

    const originalCheckpointWorkspace = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("UnsentStartRecovery.scratchWorkspace")(function* (
      name: string,
    ) {
      const fileSystem = yield* FileSystem.FileSystem;
      return yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-orchestrator-v2-${name}-` });
    }, Effect.provide(NodeServices.layer));
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : originalCheckpointWorkspace(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const replacePreparedDirectory = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Keep the Git registration, admin directory and branch; replace only the physical checkout.
  const displaced = `${cwd}-displaced`;
  yield* fs.rename(cwd, displaced);
  yield* fs.makeDirectory(cwd);
  yield* fs.copyFile(path.join(displaced, ".git"), path.join(cwd, ".git"));
  yield* fixtureGit(cwd, "rev-parse", "--verify", "HEAD");
});

const preparedRecovery = ProviderRuntimeRecovery.layer.pipe(
  Layer.provide(UnattendedStartAdmission.layer),
  Layer.provide(
    Layer.mergeAll(
      layerIdAllocatorWithRandom,
      Receipts.layer,
      Refusals.layer,
      Control.layer,
      Restart.layer.pipe(Layer.provide(EventStore.layer)),
      ContinuityAdmissionTestkit.layerAbsent,
    ),
  ),
);

const delegatePrepared = Effect.fnUntraced(function* (fixture: {
  readonly project: Project;
  readonly cwd: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly stop?: StopTiming;
  readonly newWorktree?: boolean;
  readonly immediate?: true;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const setupReached = yield* Deferred.make<void>();
  const releaseSetup = yield* Deferred.make<void>();
  const registry: ServerProvider = {
    instanceId: fixture.instanceId,
    driver: fixture.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: fixture.project.createdAt,
    models: [{ slug: fixture.model, name: fixture.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const local = Layer.mergeAll(
    Layer.succeed(GitVcsDriver.GitVcsDriver, git),
    NodeCrypto.layer,
    layerIdAllocatorWithRandom,
    Receipts.layer,
    Layer.succeed(ThreadManagement.ThreadManagementService, {
      ...threads,
      delegatedWaitState: orchestrator.delegatedWaitState,
      getThreadEventSequence: orchestrator.getThreadEventSequence,
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) => Effect.succeed(Option.liftPredicate(fixture.project, (p) => p.id === id)),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([registry]) }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ManagedFolders.ManagedProjectFolders)({
      namedProjectsRoot: fixture.project.workspaceRoot,
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(CloneTracker.ProjectCloneTracker)({}),
    Layer.mock(Terminal.TerminalManager)({}),
    Layer.mock(CheckpointStore.CheckpointStore)({}),
    layerNoTaskFolderPlans,
    Layer.mock(TextGeneration.TextGeneration)({}),
    SetupTracker.layer,
    Layer.mock(SetupScripts.ProjectSetupScriptRunner)({
      runForThread: ({ worktreePath }) =>
        Effect.gen(function* () {
          assert.equal(worktreePath, fixture.cwd);
          yield* Deferred.succeed(setupReached, undefined);
          yield* Deferred.await(releaseSetup);
          return { status: "no-script" } as const;
        }),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: (cwd) => Effect.succeed(cwd),
      currentBranch: (cwd) =>
        git
          .execute({ operation: "fixture", cwd, args: ["branch", "--show-current"] })
          .pipe(Effect.map(({ stdout }) => stdout.trim() || null)),
      hasCommit: ({ cwd, refName }) =>
        fixtureGit(cwd, "rev-parse", "--verify", refName).pipe(
          Effect.provide(NodeServices.layer),
          Effect.as(true),
          Effect.orDie,
        ),
      listLocalBranchNames: () => Effect.succeed(["main"]),
      createWorktree: ({ cwd, newRefName, refName }, options) =>
        Effect.gen(function* () {
          if (newRefName !== "prepared-branch")
            return yield* Effect.die("Unexpected fixture branch");
          yield* fixtureGit(cwd, "worktree", "add", "-b", newRefName, fixture.cwd, refName);
          const onClaimed = options?.progress?.onWorktreeClaimed;
          if (onClaimed !== undefined) yield* onClaimed(fixture.cwd);
          return { worktree: { path: fixture.cwd, refName: newRefName } };
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
    }),
  );
  const dependencies = OrchestratorMcp.layer.pipe(
    Layer.provide(ThreadLaunch.layerProduction),
    Layer.provide(local),
    Layer.provide(layerMcpServerConfig),
  );
  const context = yield* Layer.build(
    HandlersLayer.layer(OrchestratorHandlers.layer).pipe(Layer.provideMerge(dependencies)),
  );
  const toolkit = yield* OrchestratorToolkit.pipe(Effect.provide(context));
  const startParent = (key: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(key),
      threadId: parentId,
      messageId: MessageId.make(key),
      text: "Delegate work",
      attachments: [],
      modelSelection: { instanceId: fixture.instanceId, model: fixture.model },
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
  const stopParent = Effect.gen(function* () {
    const stop = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: parentStopId,
      threadId: parentId,
    });
    if (fixture.stop === "eventless before birth") {
      assert.isEmpty(stop.storedEvents);
      assert.isAbove(stop.sequence, 0);
    } else {
      assert.isNotEmpty(stop.storedEvents);
    }
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    assert.isTrue(Option.isSome(yield* outbox.get(`effect:${parentStopId}:delegated-tasks.stop`)));
  });
  const invocationScope = Effect.gen(function* () {
    const { thread, providerThreads } = yield* orchestrator.getThreadRecords(parentId, [
      "providerThreads",
    ]);
    const providerSessionId = providerThreads.find(
      ({ id }) => id === thread.activeProviderThreadId,
    )?.providerSessionId;
    assert.isString(providerSessionId);
    return {
      environmentId: EnvironmentId.make("prepared-release-recovery"),
      capabilities: new Set<McpScope.McpCapability>(["orchestration"]),
      issuedAt: initialTime,
      requestNamespace: "prepared-start-recovery",
      thread: {
        threadId: parentId,
        providerSessionId: providerSessionId!,
        providerInstanceId: fixture.instanceId,
      },
      client: undefined,
    } satisfies McpScope.McpInvocationScope;
  });
  const invoke = Effect.fnUntraced(function* (
    args: Parameters<typeof toolkit.handle<"delegate_task">>[1],
  ) {
    const scope = yield* invocationScope;
    return yield* toolkit.handle("delegate_task", args).pipe(
      Stream.unwrap,
      Stream.runLast,
      Effect.map((value) => {
        const response = Option.getOrThrow(value);
        const result = response.result;
        if (response.isFailure || !("childThreadId" in result))
          throw new Error(JSON.stringify(result));
        const { childThreadId } = result;
        if (childThreadId === null) throw new Error("Expected an admitted local child");
        return childThreadId;
      }),
      Effect.provideService(McpScope.McpInvocationContext, scope),
      Effect.provide(context),
    );
  });
  const mcpStopParent = Effect.gen(function* () {
    const scope = yield* invocationScope;
    const result = yield* toolkit
      .handle("t3_thread_interrupt", {
        threadId: parentId,
        stop: true,
        clientRequestId: "stop-parent",
      })
      .pipe(
        Stream.unwrap,
        Stream.runLast,
        Effect.provideService(McpScope.McpInvocationContext, scope),
        Effect.provide(context),
      );
    const response = Option.getOrThrow(result);
    if (response.isFailure) throw new Error(JSON.stringify(response.result));
    return response.result;
  });
  yield* startParent("parent-input");
  // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- legacy Jones control flow keeps its nested generator
  const firstMcpStop = yield* Effect.gen(function* () {
    if (fixture.stop === undefined || fixture.stop === "after birth") return undefined;
    const prior = yield* invoke({
      task: "Previous delegated work",
      clientRequestId: "before-stop",
      mode: "async",
    });
    const result =
      fixture.stop === "MCP retry"
        ? yield* mcpStopParent
        : // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- legacy Jones control flow keeps its nested generator
          yield* Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-previous-child"),
              threadId: prior,
            });
            if (fixture.stop === "eventless before birth") {
              yield* orchestrator.dispatch({
                type: "thread.stop",
                commandId: CommandId.make("first-parent-stop"),
                threadId: parentId,
                stopDelegatedTasks: false,
              });
            }
            yield* stopParent;
            return undefined;
          });
    const { runs } = yield* orchestrator.getThreadRecords(prior, ["runs"]);
    assert.equal(runs[0]?.status, "interrupted");
    yield* startParent("parent-input-after-stop");
    return result;
  });
  const threadId = yield* invoke({
    task: delegatedText,
    ...(fixture.immediate
      ? {}
      : {
          workspaceStrategy: fixture.newWorktree
            ? {
                type: "worktree",
                baseRef: "main",
                branch: "prepared-branch",
                startFromOrigin: false,
              }
            : { type: "existing_worktree", worktreePath: fixture.cwd, branch: "prepared-branch" },
        }),
    clientRequestId: "prepared-child",
    mode: "async",
  });
  if (!fixture.immediate)
    yield* Effect.raceFirst(
      Deferred.await(setupReached),
      orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
          ),
          Stream.runHead,
          Effect.flatMap(() =>
            orchestrator
              .getThreadRecords(threadId, ["turnItems"])
              .pipe(
                Effect.flatMap(({ turnItems }) => Effect.die(new Error(JSON.stringify(turnItems)))),
              ),
          ),
        ),
    );
  const { runs, messages } = yield* orchestrator.getThreadRecords(threadId, ["runs", "messages"]);
  const run = runs[0]!;
  assert.equal(run.status, fixture.immediate ? "starting" : "preparing");
  assert.equal(messages[0]?.text, delegatedText);
  const events = yield* sql<{ command_id: string }>`
    SELECT command_id FROM orchestration_events WHERE stream_id = ${threadId} AND event_type = 'run.created'
  `;
  assert.lengthOf(events, 1);
  const birthCommandId = CommandId.make(events[0]!.command_id);
  assert.deepInclude(Option.getOrThrow(yield* threads.getCommandReceipt(birthCommandId)), {
    commandType: "delegated_task.request",
    threadId: parentId,
    status: "accepted",
  });
  if (fixture.stop === "after birth") yield* stopParent;
  let releaseId = birthCommandId;
  if (!fixture.immediate) {
    yield* Deferred.succeed(releaseSetup, undefined);
    const release = yield* orchestrator
      .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === run.id &&
            event.payload.status !== "preparing",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    assert.equal(release.event.type === "run.updated" && release.event.payload.status, "starting");
    assert.isTrue(release.commandId?.startsWith(`${birthCommandId}:prepare:`));
    assert.match(
      release.commandId!.slice(birthCommandId.length),
      /^:prepare:[0-9a-f-]{36}:release$/,
    );
    releaseId = release.commandId!;
  }
  if (firstMcpStop !== undefined) {
    assert.deepEqual(yield* mcpStopParent, firstMcpStop);
    const current = yield* orchestrator.getThreadRecords(threadId, ["runs", "turnItems"]);
    assert.equal(current.runs[0]?.status, "starting");
    assert.isFalse(current.turnItems.some((item) => item.type === "run_interrupt_request"));
  }
  return { threadId, run, birthCommandId, releaseId, messageId: messages[0]!.id };
});

const launchPreparedInput = Effect.fnUntraced(function* (
  source: "mcp" | "scheduled" | "delegated",
  options: {
    readonly stop?: StopTiming;
    readonly newWorktree?: true;
    readonly immediate?: true;
    readonly unboundParent?: true;
    readonly auto?: true;
    readonly byUser?: true;
    readonly swapAtNativeBoundary?: true;
    readonly swapAtLoadBoundary?: true;
  } = {},
) {
  yield* TestClock.setTime(initialTime);
  const config = yield* Replay.makeReplayServerConfig("prepared-release-recovery");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectRoot = yield* fs.realPath(config.baseDir);
  const projectId = ProjectId.make("prepared-release-project");
  const launchId = CommandId.make("prepared-release-launch");
  const threadId = ThreadId.make("prepared-release-thread");
  const driver = ProviderDriverKind.make(source === "scheduled" ? "codex" : "claudeAgent");
  const instanceId = ProviderInstanceId.make(driver);
  const modelSelection = { instanceId, model: "synthetic" };
  const capabilities =
    source === "scheduled" ? CodexProviderCapabilities : ClaudeProviderCapabilities;
  const cwd = source === "scheduled" ? projectRoot : path.join(projectRoot, "prepared");
  if (source !== "scheduled" && !options.newWorktree) {
    yield* Effect.all(
      [
        fs.copy(path.join(preparedWorktreeTemplate, ".git"), path.join(projectRoot, ".git")),
        fs.copy(path.join(preparedWorktreeTemplate, "prepared"), cwd),
      ],
      { concurrency: 2 },
    ).pipe(Effect.uninterruptible);
    yield* fs.writeFileString(
      path.join(cwd, ".git"),
      `gitdir: ${path.join(projectRoot, ".git", "worktrees", "prepared")}\n`,
    );
    yield* fs.writeFileString(
      path.join(projectRoot, ".git", "worktrees", "prepared", "gitdir"),
      `${path.join(cwd, ".git")}\n`,
    );
  } else {
    yield* fs
      .copy(path.join(preparedBaseTemplate, ".git"), path.join(projectRoot, ".git"))
      .pipe(Effect.uninterruptible);
  }
  const sends: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
  const opens: string[] = [];
  const beforeNative: string[] = [];
  const nativeLoads: string[] = [];
  const unsupported = () => Effect.die("Unexpected provider operation");
  const database = SqlitePersistence.layerMemory;
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, config);
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(configLayer),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const checkout = PreparedCheckout.layer.pipe(
    Layer.provide(git),
    Layer.provide(Environment.layerIdentity),
    Layer.provide(configLayer),
    Layer.provide(database),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const adapters = AdapterRegistry.layerFromAdapters([
    {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          opens.push(input.providerSessionId);
          const now = yield* DateTime.now;
          return yield* Replay.withReplayThreadPublication(input, {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.never,
            ensureThread: ({ existingProviderThread, runtimePolicy }) =>
              Effect.gen(function* () {
                if (existingProviderThread === undefined)
                  return yield* Effect.die("Expected the original provider thread");
                if (options.swapAtLoadBoundary)
                  yield* replacePreparedDirectory(cwd).pipe(
                    Effect.provide(NodeServices.layer),
                    Effect.orDie,
                  );
                yield* (yield* CurrentRevalidation) ?? Effect.void;
                nativeLoads.push(runtimePolicy.cwd ?? "");
                return {
                  ...existingProviderThread,
                  nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
                  status: "idle",
                } as const;
              }),
            resumeThread: unsupported,
            startTurn: (turn) =>
              Effect.gen(function* () {
                beforeNative.push(turn.attemptId);
                if (options.swapAtNativeBoundary)
                  yield* replacePreparedDirectory(cwd).pipe(
                    Effect.provide(NodeServices.layer),
                    Effect.orDie,
                  );
                if (turn.revalidateStartAdmission !== undefined)
                  yield* turn.revalidateStartAdmission;
                sends.push(turn);
              }),
            steerTurn: unsupported,
            interruptTurn: unsupported,
            respondToRuntimeRequest: unsupported,
            readThreadSnapshot: unsupported,
            rollbackThread: unsupported,
            forkThread: unsupported,
          });
        }),
    },
  ]);
  const replay = Replay.layerWithRegistryAndServices(
    {
      name: "prepared-release-recovery",
      ...(source === "scheduled" ? { runtimePolicyOverride: { cwd } } : {}),
    },
    adapters,
    {
      continueThreadsAfterServerUpdate: true,
      runEffectWorker: false,
      useProductionThreadManagement: options.stop !== undefined && options.stop !== "after birth",
      serverConfigLayer: configLayer,
      databaseLayer: database,
    },
  );
  const context = yield* Layer.build(
    Layer.merge(replay, adapters).pipe(Layer.provideMerge(checkout), Layer.provideMerge(git)),
  );
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES(${projectId},'Synthetic',${projectRoot},'[]',${now},${now})`;
    const workspaceStrategy =
      source === "scheduled"
        ? ({ type: options.auto ? "auto" : "root" } as const)
        : ({ type: "worktree", baseRef: "main" } as const);
    const imageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGaQAAAAASUVORK5CYII=",
      "base64",
    );
    const image = {
      type: "image",
      id: ChatAttachmentId.make(createDeterministicAttachmentId(threadId, "prepared")!),
      name: "prepared.png",
      mimeType: "image/png",
      sizeBytes: imageBytes.length,
    } satisfies ChatAttachment;
    if (source === "mcp") {
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: image,
      });
      assert.isNotNull(attachmentPath);
      yield* fs.writeFile(attachmentPath!, imageBytes);
    }
    const input: Pick<
      ProviderAdapter.ProviderAdapterTurnMessage,
      "messageId" | "text" | "attachments" | "scheduledTaskId"
    > & { readonly context?: OrchestrationMessageContext } = {
      messageId: MessageId.make("prepared-release-input"),
      text: delegatedText,
      ...(source === "delegated"
        ? { attachments: [] }
        : source === "scheduled"
          ? { attachments: [], scheduledTaskId: ScheduledTaskId.make("schedule:prepared") }
          : {
              attachments: [image],
              context: {
                version: 1 as const,
                records: [
                  {
                    version: 1 as const,
                    contextId: ComposerContextId.make("prepared-image"),
                    kind: "image" as const,
                    label: image.name,
                    attachmentId: image.id,
                    name: image.name,
                    mimeType: image.mimeType,
                    sizeBytes: image.sizeBytes,
                  },
                ],
              },
            }),
    };
    const actor =
      source === "scheduled" || options.byUser
        ? { createdBy: "user" as const, creationSource: "web" as const }
        : { createdBy: "agent" as const, creationSource: "mcp" as const };
    // ThreadLaunch carries a scheduled user input in its create command and
    // records an MCP agent's initial prompt through a distinct dispatch.
    const inheritsWorktree = options.immediate === true && options.unboundParent !== true;
    const created = yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: source === "delegated" ? CommandId.make("create-parent") : launchId,
      threadId: source === "delegated" ? parentId : threadId,
      projectId,
      title: "Prepared input",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: inheritsWorktree ? "prepared-branch" : null,
      worktreePath: inheritsWorktree ? cwd : null,
      ...actor,
      ...(source === "scheduled" ? { initialMessage: { ...input, workspaceStrategy } } : {}),
    });
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    if (source === "delegated") {
      const delegated = yield* delegatePrepared({
        project: {
          id: projectId,
          title: "Synthetic",
          workspaceRoot: projectRoot,
          scripts: [],
          defaultModelSelection: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        cwd,
        instanceId,
        driver,
        model: modelSelection.model,
        ...options,
      });
      const originalId = `effect:${delegated.releaseId}:provider-turn.start:${delegated.run.id}`;
      assert.deepInclude(Option.getOrThrow(yield* outbox.get(originalId)), {
        status: "pending",
        attemptCount: 0,
      });
      return {
        ...delegated,
        context,
        actor,
        modelSelection,
        cwd,
        sends,
        opens,
        beforeNative,
        nativeLoads,
        originalId,
        input: { ...input, messageId: delegated.messageId },
        release: undefined,
      };
    }
    const birthCommandId =
      source !== "mcp" ? launchId : CommandId.make(`${launchId}:initial-message`);
    const born =
      source === "scheduled"
        ? created
        : yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: birthCommandId,
            threadId,
            ...actor,
            ...input,
            modelSelection,
            dispatchMode: { type: "defer_start", workspaceStrategy },
          });
    const run = born.storedEvents.flatMap(({ event }) =>
      event.type === "run.created" ? [event.payload] : [],
    )[0]!;
    assert.equal(run.status, "preparing");
    assert.isNotNull(run.activeAttemptId);
    assert.isEmpty(yield* outbox.listByThreadId(threadId));
    if (source === "mcp") {
      yield* orchestrator.dispatch({
        type: "prepared-run.progress",
        commandId: CommandId.make(`${launchId}:progress:worktree`),
        threadId,
        runId: run.id,
        phase: "worktree",
      });
    }
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`${launchId}:workspace`),
      threadId,
      worktreePath: source !== "scheduled" ? cwd : null,
      branch: source !== "scheduled" ? "prepared-branch" : "main",
    });
    if (source === "mcp") {
      yield* orchestrator.dispatch({
        type: "prepared-run.progress",
        commandId: CommandId.make(`${launchId}:progress:setup`),
        threadId,
        runId: run.id,
        phase: "setup",
      });
    }
    const releaseId = CommandId.make(`${launchId}:release`);
    const release = yield* orchestrator.dispatch({
      type: "prepared-run.release",
      commandId: releaseId,
      threadId,
      runId: run.id,
    });
    const originalId = `effect:${releaseId}:provider-turn.start:${run.id}`;
    const rows = yield* outbox.listByThreadId(threadId);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], {
      id: originalId,
      status: "pending",
      attemptCount: 0,
      request: { type: "provider-turn.start", runId: run.id },
    });
    return {
      context,
      run,
      input,
      actor,
      modelSelection,
      cwd,
      sends,
      opens,
      beforeNative,
      nativeLoads,
      originalId,
      releaseId,
      release,
      birthCommandId,
    };
  }).pipe(Effect.provide(context));
});

const reconcilePrepared = (elapsed: number, trigger: "startup" | "shutdown" = "startup") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(initialTime + elapsed);
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    yield* recovery.reconcile(trigger);
  }).pipe(Effect.provide(preparedRecovery, { local: true }));

// Prepared-input tests run real PreparedStartCheckout git observations (~300-450 git spawns each).
// Running them sequentially keeps worker RSS low so Linux fork() per git spawn stays fast.
describe("prepared start recovery", () => {
  it.effect.each([
    { name: "scheduled root", source: "scheduled", options: {} },
    { name: "MCP with attachment", source: "mcp", options: {} },
    { name: "MCP delegation to an existing worktree", source: "delegated", options: {} },
    {
      name: "MCP delegation sharing its parent's checkout",
      source: "delegated",
      options: { immediate: true },
    },
    {
      name: "MCP delegation sharing its parent's checkout after a retained Stop",
      source: "delegated",
      options: { immediate: true, stop: "before birth" },
    },
    {
      name: "MCP delegation to a new worktree after a retained parent Stop",
      source: "delegated",
      options: { stop: "before birth", newWorktree: true },
    },
    {
      name: "MCP delegation to a new worktree after an eventless parent Stop",
      source: "delegated",
      options: { stop: "eventless before birth", newWorktree: true },
    },
  ] as const)(
    "dispatches the original $name input once after two reconciliations",
    ({ source, options }) =>
      Effect.gen(function* () {
        const prepared = yield* launchPreparedInput(source, options);
        const { run, originalId, input, actor, sends } = prepared;
        yield* Effect.gen(function* () {
          yield* reconcilePrepared(1);
          yield* reconcilePrepared(2);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const rows = yield* outbox.listByThreadId(run.threadId);
          assert.lengthOf(rows, 3);
          assert.deepInclude(
            rows.find((row) => row.id === originalId),
            {
              status: "cancelled",
              attemptCount: 0,
            },
          );
          assert.lengthOf(
            rows.filter((row) => row.status === "cancelled" && row.attemptCount === 0),
            2,
          );
          const pending = rows.find((row) => row.status === "pending");
          assert.isDefined(pending);
          assert.isEmpty(sends);
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          if ("stop" in options) {
            assert.isTrue(yield* worker.runUrgentOnce());
            assert.deepInclude(
              Option.getOrThrow(yield* outbox.get(`effect:${parentStopId}:delegated-tasks.stop`)),
              { status: "succeeded", attemptCount: 1 },
            );
            assert.isEmpty(sends);
          }
          // A Stop before provider start queues a capture of each stopped run's files. The worker
          // runs those before the recovered start, which runs once.
          const sqlPending = yield* SqlClient.SqlClient;
          const [pendingCaptures] = yield* sqlPending<{ captures: number }>`
          SELECT COUNT(*) AS captures FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'checkpoint.capture' AND status = 'pending'`;
          const captures = pendingCaptures?.captures ?? 0;
          if (!("stop" in options)) assert.equal(captures, 0);
          for (let capture = 0; capture < captures; capture++)
            assert.isTrue(yield* worker.runOnce());
          assert.isTrue(yield* worker.runOnce());
          assert.isFalse(yield* worker.runOnce());
          assert.deepInclude(Option.getOrUndefined(yield* outbox.get(pending!.id)), {
            status: "succeeded",
            attemptCount: 1,
          });
          assert.lengthOf(sends, 1);
          const [sent] = sends;
          assert.deepInclude(sent, {
            threadId: run.threadId,
            runId: run.id,
            attemptId: run.activeAttemptId!,
            modelSelection: prepared.modelSelection,
          });
          assert.equal(sent?.runtimePolicy.cwd, prepared.cwd);
          const { context, ...nativeMessage } = input;
          const provenance = {
            scheduled:
              '[T3 Code: scheduled task "schedule:prepared" sent this prompt, not the user typing in this chat.]',
            mcp: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]",
            delegated:
              '[T3 Code: the agent in T3 thread "prepared-release-parent" sent this message, not the user.]',
          } as const;
          assert.deepEqual(sent?.message, {
            ...nativeMessage,
            ...actor,
            text: `${provenance[source]}\n\n${input.text}`,
            ...(source === "delegated"
              ? { senderThreadId: ThreadId.make("prepared-release-parent") }
              : {}),
          });
          const projection = yield* ProjectionStore.ProjectionStoreV2;
          const records = yield* projection.getThreadRecords(run.threadId, [
            "runs",
            "attempts",
            "messages",
          ]);
          assert.deepEqual(
            records.runs.map((row) => row.id),
            [run.id],
          );
          assert.deepEqual(
            records.attempts.map((row) => row.id),
            [run.activeAttemptId],
          );
          assert.deepEqual(
            records.messages.map((row) => row.id),
            [input.messageId],
          );
          assert.equal(records.messages[0]?.text, input.text);
          assert.deepEqual(records.messages[0]?.attachments, input.attachments);
          assert.deepEqual(records.messages[0]?.context, context);
        }).pipe(Effect.provide(prepared.context));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "missing birth receipt",
    "missing release receipt",
    "unresolved preparation",
    "changed captured selection",
    "changed workspace",
    "replacement checkout at the same path",
    "missing checkout witness",
    "mismatched checkout witness",
    "auto workspace without durable checkout identity",
    "wrong delegated parent receipt",
    "different delegated task child",
    "pruned delegated birth evidence",
    "later checkpoint scope",
    "claimed original",
    "native creation guard",
    "Stop",
  ] as const)("does not resend a prepared input with %s", (scenario) =>
    Effect.gen(function* () {
      const prepared = yield* scenario === "auto workspace without durable checkout identity"
        ? launchPreparedInput("scheduled", { auto: true })
        : launchPreparedInput(
            scenario === "wrong delegated parent receipt" ||
              scenario === "different delegated task child" ||
              scenario === "pruned delegated birth evidence"
              ? "delegated"
              : "mcp",
          );
      const { run, sends, originalId, release, releaseId, birthCommandId } = prepared;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* TestClock.setTime(initialTime + 1);
        switch (scenario) {
          case "missing birth receipt":
          case "missing release receipt":
            yield* sql`DELETE FROM orchestration_command_receipts
            WHERE command_id = ${scenario === "missing birth receipt" ? birthCommandId : releaseId}`;
            break;
          case "unresolved preparation":
            yield* sql`UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.status', 'running')
            WHERE command_id = ${releaseId} AND event_type = 'turn-item.updated'`;
            break;
          case "changed captured selection":
            yield* sql`UPDATE orchestration_events SET payload_json = json_set(payload_json,
              '$.modelSelection.model', 'older-model')
            WHERE command_id = ${birthCommandId} AND event_type = 'run.created'`;
            break;
          case "changed workspace": {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("prepared-release-changed-branch"),
              threadId: run.threadId,
              branch: "other-branch",
            });
            break;
          }
          case "replacement checkout at the same path":
            yield* replacePreparedDirectory(prepared.cwd);
            break;
          case "missing checkout witness":
            yield* sql`DELETE FROM jones_prepared_start_checkouts WHERE run_id = ${run.id}`;
            break;
          case "mismatched checkout witness":
            yield* sql`UPDATE jones_prepared_start_checkouts
            SET release_event_id = 'event:another-release' WHERE run_id = ${run.id}`;
            break;
          case "auto workspace without durable checkout identity":
            assert.isEmpty(
              yield* sql`SELECT 1 FROM jones_prepared_start_checkouts WHERE run_id = ${run.id}`,
            );
            break;
          case "wrong delegated parent receipt":
            yield* sql`UPDATE orchestration_command_receipts SET aggregate_id = ${run.threadId}
            WHERE command_id = ${birthCommandId}`;
            break;
          case "different delegated task child":
            yield* sql`UPDATE orchestration_v2_projection_subagents SET child_thread_id = 'some-other-child'
            WHERE thread_id = ${parentId} AND child_thread_id = ${run.threadId}`;
            break;
          case "pruned delegated birth evidence":
            yield* sql`DELETE FROM orchestration_events
            WHERE command_id = ${birthCommandId} AND event_type = 'run-attempt.created'`;
            break;
          case "later checkpoint scope": {
            const sink = yield* EventSink.EventSinkV2;
            const scope = release?.storedEvents.find(
              ({ event }) => event.type === "checkpoint-scope.created",
            )?.event;
            if (scope?.type !== "checkpoint-scope.created")
              return yield* Effect.die("Expected released root scope");
            yield* sink.writeWithEffects({
              events: [
                {
                  ...scope,
                  id: EventId.make("event:later-checkpoint-scope"),
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...scope.payload,
                    id: CheckpointScopeId.make("scope:later-checkpoint"),
                  },
                },
              ],
              effects: [],
            });
            break;
          }
          case "claimed original": {
            const claimed = yield* outbox.claimNext({
              workerId: "prepared-interrupted-after-claim",
            });
            assert.equal(Option.getOrUndefined(claimed)?.id, originalId);
            break;
          }
          case "native creation guard":
            yield* sql`UPDATE orchestration_v2_effect_outbox
            SET payload_json = json_object('request', json(payload_json),
              'nativeCreationExecutionReference', json_object(
                'version', 2, 'claimId', 'native-claim', 'stageCommandId', ${releaseId},
                'stage', 'native_command', 'effectId', effect_id
              ))
            WHERE effect_id = ${originalId}`;
            break;
          case "Stop": {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("prepared-release-interrupt"),
              threadId: run.threadId,
              runId: run.id,
            });
            break;
          }
        }
        yield* reconcilePrepared(2);
        const rows = (yield* outbox.listByThreadId(run.threadId)).filter(
          ({ request }) => request.type === "provider-turn.start",
        );
        assert.lengthOf(rows, 1);
        assert.deepInclude(rows[0], { id: originalId, status: "cancelled" });
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        assert.equal(
          (yield* projection.getRun(run.threadId, run.id))?.status,
          scenario === "Stop" ? "interrupted" : "cancelled",
        );
        assert.isEmpty(sends);
      }).pipe(Effect.provide(prepared.context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "shared", options: { immediate: true } },
    { name: "prepared", options: { newWorktree: true } },
  ] as const)("keeps the later $name child after retrying the same MCP Stop", ({ options }) =>
    Effect.gen(function* () {
      const child = yield* launchPreparedInput("delegated", { ...options, stop: "MCP retry" });
      assert.isEmpty(child.sends);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a later child outside delayed Stop after pruning its birth batch", () =>
    Effect.gen(function* () {
      const child = yield* launchPreparedInput("delegated", {
        stop: "before birth",
        immediate: true,
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [birth] = yield* sql<{ sequence: number }>`
        SELECT sequence FROM orchestration_events
        WHERE command_id = ${child.birthCommandId} AND event_type = 'thread.created'
      `;
        assert.isDefined(birth);
        // Maintenance keeps thread.created even when its surrounding history is pruned.
        yield* sql`DELETE FROM orchestration_events
        WHERE sequence <= ${birth!.sequence} AND event_type <> 'thread.created'`;
        yield* sql`INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${EVENT_LOG_PRUNED_THROUGH_PROJECTION}, 1, ${birth!.sequence}, datetime('now'))
        ON CONFLICT (projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runUrgentOnce());
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.deepInclude(
          Option.getOrThrow(yield* outbox.get(`effect:${parentStopId}:delegated-tasks.stop`)),
          { status: "succeeded", attemptCount: 1 },
        );
        assert.deepInclude(Option.getOrThrow(yield* outbox.get(child.originalId)), {
          status: "pending",
          attemptCount: 0,
        });
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        assert.equal(
          (yield* projection.getRun(child.run.threadId, child.run.id))?.status,
          "starting",
        );
        assert.isEmpty(child.sends);
      }).pipe(Effect.provide(child.context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "at startup when Stop fell between birth and release",
      at: "startup",
      immediate: undefined,
    },
    {
      name: "at claim when Stop fell between birth and release",
      at: "claim",
      immediate: undefined,
    },
    { name: "at claim when Stop followed an immediate birth", at: "claim", immediate: true },
    { name: "at claim when the earlier Stop event was pruned", at: "pruned", immediate: undefined },
  ] as const)("blocks a delegated input $name", ({ at, immediate }) =>
    Effect.gen(function* () {
      const prepared = yield* launchPreparedInput("delegated", {
        stop: at === "pruned" ? "before birth" : "after birth",
        ...(immediate === undefined ? {} : { immediate }),
      });
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const rows = outbox
          .listByThreadId(prepared.run.threadId)
          .pipe(
            Effect.map((rows) =>
              rows.filter(({ request }) => request.type === "provider-turn.start"),
            ),
          );
        if (at === "startup") {
          yield* reconcilePrepared(1);
          assert.lengthOf(yield* rows, 1);
        } else {
          // Exercise claim admission independently of the startup Stop check.
          if (at === "pruned") {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM orchestration_events WHERE sequence = (
              SELECT result_sequence FROM orchestration_command_receipts WHERE command_id = ${parentStopId}
            )`;
          }
          yield* outbox.reconcileAfterProcessLoss;
          const candidate = recoveryResendEffect(
            prepared.run,
            CommandId.make("stale-reconciliation"),
          );
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.writeWithEffects({ events: [], effects: [candidate] });
          const parked = yield* outbox.claimNext({
            workerId: "parked-parent-stop",
            lane: "control",
          });
          assert.equal(Option.getOrThrow(parked).id, `effect:${parentStopId}:delegated-tasks.stop`);
          const runStale = Effect.flatMap(EffectWorker.OrchestrationEffectWorkerV2, (worker) =>
            worker.runOnce(),
          ).pipe(
            Effect.provide(
              EffectWorker.layerWithOptions({ workerId: "prepared-stale-reconciliation" }).pipe(
                Layer.provide(
                  RecoveryStartDenial.layer.pipe(
                    Layer.provide(Layer.merge(layerIdAllocatorWithRandom, Receipts.layer)),
                  ),
                ),
              ),
            ),
          );
          // A Stop before provider start queues a capture of the stopped child run's files. The
          // worker runs it ahead of the stale candidate, which must not run. The parent's own
          // capture waits behind its parked Stop.
          const sqlCaptures = yield* SqlClient.SqlClient;
          const [childCaptures] = yield* sqlCaptures<{ captures: number }>`
          SELECT COUNT(*) AS captures FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'checkpoint.capture' AND status = 'pending'
            AND thread_id <> ${parentId}`;
          const captures = childCaptures?.captures ?? 0;
          for (let capture = 0; capture < captures; capture++) assert.isTrue(yield* runStale);
          const ran = yield* runStale;
          assert.isFalse(ran);
          assert.deepInclude(Option.getOrThrow(yield* outbox.get(candidate.id)), {
            status: "failed",
            attemptCount: 0,
            leaseOwner: null,
          });
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          assert.equal(
            (yield* projections.getRun(prepared.run.threadId, prepared.run.id))?.status,
            "starting",
          );
        }
        assert.deepInclude(
          (yield* rows).find((row) => row.id === prepared.originalId),
          {
            status: "cancelled",
            attemptCount: 0,
          },
        );
        assert.isEmpty(prepared.opens);
        assert.isEmpty(prepared.sends);
      }).pipe(Effect.provide(prepared.context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "wrong parent receipt",
    "missing task birth",
    "changed inherited checkout",
    "an unbound parent",
  ] as const)("holds an immediate delegation with %s", (scenario) =>
    Effect.gen(function* () {
      const child = yield* launchPreparedInput("delegated", {
        immediate: true,
        ...(scenario === "an unbound parent" ? { unboundParent: true } : {}),
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (scenario === "wrong parent receipt") {
          yield* sql`UPDATE orchestration_command_receipts SET aggregate_id = ${child.run.threadId}
            WHERE command_id = ${child.birthCommandId}`;
        } else if (scenario === "missing task birth") {
          yield* sql`DELETE FROM orchestration_events
            WHERE command_id = ${child.birthCommandId} AND event_type = 'subagent.updated'`;
        } else if (scenario === "changed inherited checkout") {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("immediate-start-changed-branch"),
            threadId: child.run.threadId,
            branch: "other-branch",
          });
        }
        yield* reconcilePrepared(1);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const starts = (yield* outbox.listByThreadId(child.run.threadId)).filter(
          ({ request }) => request.type === "provider-turn.start",
        );
        assert.lengthOf(starts, 1);
        assert.deepInclude(starts[0], {
          id: child.originalId,
          status: "cancelled",
          attemptCount: 0,
        });
        assert.isEmpty(child.opens);
      }).pipe(Effect.provide(child.context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["mcp", "after enqueue"],
    ["mcp", "at the adapter boundary"],
    ["mcp", "at the native thread-load boundary"],
    ["mcp", "when the witness disappears"],
    ["delegated", "after enqueue"],
    ["delegated", "at the native thread-load boundary"],
    ["delegated", "when the witness disappears"],
  ] as const)("holds a %s replacement %s", ([source, scenario]) =>
    Effect.gen(function* () {
      const prepared = yield* launchPreparedInput(source, {
        ...(source === "delegated" ? { immediate: true } : {}),
        ...(scenario === "at the adapter boundary" ? { swapAtNativeBoundary: true } : {}),
        ...(scenario === "at the native thread-load boundary" ? { swapAtLoadBoundary: true } : {}),
      });
      yield* Effect.gen(function* () {
        yield* reconcilePrepared(1);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const pending = (yield* outbox.listByThreadId(prepared.run.threadId)).find(
          (row) => row.status === "pending",
        );
        assert.isDefined(pending);
        assert.equal(pending?.attemptCount, 0);
        if (scenario === "after enqueue") yield* replacePreparedDirectory(prepared.cwd);
        if (scenario === "when the witness disappears") {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM jones_prepared_start_checkouts WHERE run_id = ${prepared.run.id}`;
        }
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
        // A run that reached the adapter settles as failed, and every settled run captures its
        // rollback checkpoint. The worker claims that capture, never a second start.
        if (scenario === "at the adapter boundary") {
          const captureId = `effect:checkpoint.capture:${prepared.run.id}`;
          assert.deepInclude(Option.getOrUndefined(yield* outbox.get(captureId)), {
            status: "pending",
            attemptCount: 0,
          });
          assert.isTrue(yield* worker.runOnce());
          assert.deepInclude(Option.getOrUndefined(yield* outbox.get(captureId)), {
            status: "succeeded",
            attemptCount: 1,
          });
        }
        assert.isFalse(yield* worker.runOnce());
        const settled = Option.getOrThrow(yield* outbox.get(pending!.id));
        assert.equal(settled.attemptCount, 1);
        assert.isEmpty(prepared.sends);
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        assert.equal(
          (yield* projection.getRun(prepared.run.threadId, prepared.run.id))?.status,
          "failed",
        );
        const adapterWasReached = scenario === "at the adapter boundary";
        const openWasReached =
          adapterWasReached || scenario === "at the native thread-load boundary";
        assert.lengthOf(prepared.opens, openWasReached ? 1 : 0);
        assert.lengthOf(prepared.nativeLoads, adapterWasReached ? 1 : 0);
        assert.lengthOf(prepared.beforeNative, adapterWasReached ? 1 : 0);
      }).pipe(Effect.provide(prepared.context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends a user's first message from a new worktree once after a planned restart", () =>
    Effect.gen(function* () {
      const { run, input, sends, cwd, context } = yield* launchPreparedInput("mcp", {
        byUser: true,
      });
      yield* Effect.gen(function* () {
        yield* reconcilePrepared(1, "shutdown");
        yield* reconcilePrepared(1_000);
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
        assert.isFalse(yield* worker.runOnce());
        assert.lengthOf(sends, 1);
        assert.deepInclude(sends[0], { threadId: run.threadId, runId: run.id });
        assert.deepInclude(sends[0]?.message, { messageId: input.messageId, text: input.text });
        assert.equal(sends[0]?.runtimePolicy.cwd, cwd);
      }).pipe(Effect.provide(context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const seedUnattendedStart = Effect.fnUntraced(function* (
  source: "mcp" | "scheduled" | "user",
  followUp = false,
) {
  yield* TestClock.setTime(initialTime);
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectRoot = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "recovery-cwd-" }),
  );
  const cwd = path.join(projectRoot, "workspace");
  yield* fs.makeDirectory(cwd);
  const projectId = ProjectId.make("project:unattended-recovery");
  const sql = yield* SqlClient.SqlClient;
  const timestamp = DateTime.formatIso(now);
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES(${projectId},'Recovery fixture',${cwd},'[]',${timestamp},${timestamp})`;
  const bornQueued = source === "scheduled";
  const threadId = ThreadId.make("thread:unattended-recovery");
  const runId = RunId.make("run:unattended-recovery");
  const attemptId = RunAttemptId.make("attempt:unattended-recovery");
  const rootNodeId = NodeId.make("node:unattended-recovery");
  const providerThreadId = ProviderThreadId.make("provider-thread:unattended-recovery");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
  const driver = ProviderDriverKind.make("codex");
  const actor =
    source !== "mcp"
      ? { createdBy: "user" as const, creationSource: "web" as const }
      : { createdBy: "agent" as const, creationSource: "mcp" as const };
  const thread: OrchestrationV2AppThread = {
    ...actor,
    id: threadId,
    projectId,
    title: "Unattended input",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const providerThread: OrchestrationV2ProviderThread = {
    id: providerThreadId,
    appThreadId: threadId,
    ownerNodeId: null,
    providerInstanceId,
    providerSessionId: ProviderSessionId.make("session:unattended-recovery"),
    driver,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ConversationMessage = {
    ...actor,
    ...(bornQueued ? { scheduledTaskId: ScheduledTaskId.make("scheduled:recovery") } : {}),
    id: MessageId.make("message:unattended-recovery"),
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: "Deliver the original unattended input",
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: followUp ? 2 : 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: message.id,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    queuePosition: null,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId,
    providerInstanceId,
    providerThreadId,
    providerTurnId: null,
    reason: "initial",
    status: "pending",
    startedAt: null,
    completedAt: null,
  };
  const birthId = CommandId.make("command:unattended-recovery:birth");
  const startId = bornQueued ? CommandId.make("command:unattended-recovery:promote") : birthId;
  const original: EffectOutbox.PendingOrchestrationEffectV2 = {
    id: `effect:${startId}:provider-turn.start:${runId}`,
    commandId: startId,
    threadId,
    request: { type: "provider-turn.start", runId },
  };
  const base = { threadId, providerInstanceId, occurredAt: now };
  const runBase = { ...base, runId, nodeId: rootNodeId };
  const event = (name: string) => EventId.make(`event:unattended-recovery:${name}`);
  const birth = yield* sink.commitCommand({
    commandId: birthId,
    commandType: "message.dispatch",
    threadId,
    acceptedAt: now,
    events: [
      { ...base, id: event("thread"), type: "thread.created", payload: thread },
      { ...base, id: event("provider"), type: "provider-thread.updated", payload: providerThread },
      ...(followUp
        ? [
            {
              ...base,
              id: event("earlier-run"),
              type: "run.created" as const,
              payload: {
                ...run,
                id: RunId.make("run:unattended-recovery:earlier"),
                ordinal: 1,
                userMessageId: MessageId.make("message:unattended-recovery:earlier"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed" as const,
                startedAt: now,
                completedAt: now,
              },
            },
          ]
        : []),
      {
        ...runBase,
        id: event("run"),
        type: "run.created",
        payload: bornQueued ? { ...run, status: "queued", queuePosition: 1 } : run,
      },
      { ...runBase, id: event("attempt"), type: "run-attempt.created", payload: attempt },
      { ...runBase, id: event("message"), type: "message.updated", payload: message },
    ],
    effects: bornQueued ? [] : [original],
  });
  if (bornQueued) {
    yield* sink.writeWithEffects({
      commandId: startId,
      queuePromotion: { commandId: startId, threadId, runId },
      events: [
        {
          ...runBase,
          id: event("promotion-input"),
          type: "turn-item.updated",
          payload: {
            ...actor,
            id: TurnItemId.make("item:unattended-recovery"),
            threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 100,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: message.id,
            scheduledTaskId: message.scheduledTaskId!,
            text: message.text,
            attachments: message.attachments,
            inputIntent: "queued_turn",
          },
        },
        { ...runBase, id: event("promotion"), type: "run.updated", payload: run },
      ],
      effects: [original],
    });
  }
  return { run, attempt, message, providerThread, original, birth, cwd };
});

describe.concurrent("unattended and crash recovery", () => {
  it.effect.each(["mcp", "scheduled"] as const)(
    "never repeats a %s send accepted before any provider turn was stored",
    (source) =>
      Effect.gen(function* () {
        const { run, attempt, message, providerThread, original, cwd } =
          yield* seedUnattendedStart(source);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const admission = yield* StartAdmission;
        const sends: string[] = [];
        const send = (text: string) => Effect.sync(() => sends.push(text));
        const row = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "provider-before-crash", lane: "turns" }),
        );
        assert.equal(row.id, original.id);
        yield* withActiveEffectClaim(outbox, row, 10_000, true, () =>
          Effect.gen(function* () {
            const claim = yield* admission.capture({
              threadId: run.threadId,
              run,
              attemptId: attempt.id,
              providerThread,
            });
            if (claim.revalidateCheckout) yield* claim.revalidateCheckout(cwd);
            yield* claim.revalidate;
            yield* send(message.text);
          }),
        );
        // Crash before writing either the provider turn or the worker's completion.
        for (const elapsed of [1, 2]) {
          yield* TestClock.setTime(initialTime + elapsed);
          yield* recovery.reconcile("startup");
          const retry = yield* outbox.claimNext({
            workerId: "provider-after-crash",
            lane: "turns",
          });
          if (Option.isSome(retry) && retry.value.request.type === "provider-turn.start")
            yield* send(message.text);
          assert.isTrue(Option.isNone(retry));
          assert.deepEqual(sends, [message.text]);
        }
        const starts = (yield* outbox.listByThreadId(run.threadId)).filter(
          (effect) => effect.request.type === "provider-turn.start",
        );
        assert.lengthOf(starts, 1);
        assert.equal(starts[0]?.status, "cancelled");
      }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect.each(["mcp", "scheduled"] as const)(
    "delivers one %s start after two reconciliations that the worker never claimed",
    (source) =>
      Effect.gen(function* () {
        const { run, attempt, message, providerThread, original, cwd } =
          yield* seedUnattendedStart(source);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const admission = yield* StartAdmission;
        const sends: Array<{ readonly effectId: string; readonly text: string }> = [];
        for (const elapsed of [1, 2]) {
          yield* TestClock.setTime(initialTime + elapsed);
          assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
        }
        const rows = yield* outbox.listByThreadId(run.threadId);
        assert.lengthOf(rows, 3);
        assert.deepInclude(
          rows.find((row) => row.id === original.id),
          {
            status: "cancelled",
            attemptCount: 0,
          },
        );
        assert.lengthOf(
          rows.filter((row) => row.status === "cancelled" && row.attemptCount === 0),
          2,
        );
        const pending = rows.find((row) => row.status === "pending");
        assert.isDefined(pending);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const executor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
          execute: (row) =>
            Effect.gen(function* () {
              assert.deepEqual(row.request, { type: "provider-turn.start", runId: run.id });
              const claim = yield* admission.capture({
                threadId: run.threadId,
                run,
                attemptId: attempt.id,
                providerThread,
              });
              assert.isDefined(claim.revalidateCheckout);
              yield* claim.revalidateCheckout!(cwd);
              yield* claim.revalidate;
              const messages = yield* projections.getMessagesById(run.threadId, [
                run.userMessageId,
              ]);
              sends.push({ effectId: row.id, text: messages.get(run.userMessageId)!.text });
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectWorker.OrchestrationEffectExecutionError({
                    effectId: row.id,
                    effectType: row.request.type,
                    cause,
                  }),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.isTrue(yield* worker.runOnce());
          assert.isFalse(yield* worker.runOnce());
        }).pipe(Effect.provide(EffectWorker.layer.pipe(Layer.provide(executor))));
        assert.deepEqual(sends, [{ effectId: pending?.id, text: message.text }]);
        assert.deepInclude(Option.getOrUndefined(yield* outbox.get(pending!.id)), {
          status: "succeeded",
          attemptCount: 1,
        });
      }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect.each(["mcp", "scheduled"] as const)(
    "holds a recovered %s start when its original directory is replaced",
    (source) =>
      Effect.gen(function* () {
        const { run, original, cwd } = yield* seedUnattendedStart(source);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* TestClock.setTime(initialTime + 1);
        assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
        const replacement = (yield* outbox.listByThreadId(run.threadId)).find(
          (row) => row.status === "pending",
        );
        assert.isDefined(replacement);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.rename(cwd, `${cwd}-displaced`);
        yield* fs.makeDirectory(cwd);

        yield* TestClock.setTime(initialTime + 2);
        assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 1);
        const rows = yield* outbox.listByThreadId(run.threadId);
        assert.lengthOf(rows, 2);
        for (const id of [original.id, replacement!.id])
          assert.deepInclude(
            rows.find((row) => row.id === id),
            {
              status: "cancelled",
              attemptCount: 0,
            },
          );
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        assert.equal((yield* projection.getRun(run.threadId, run.id))?.status, "cancelled");
      }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect(
    "refuses native delivery when a recovered MCP start loses its checkout after claim",
    () =>
      Effect.gen(function* () {
        const { run, attempt, providerThread, cwd } = yield* seedUnattendedStart("mcp");
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const admission = yield* StartAdmission;
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(initialTime + 1);
        assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
        const refusals: string[] = [];
        const executor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
          execute: (row) =>
            Effect.gen(function* () {
              const claim = yield* admission.capture({
                threadId: run.threadId,
                run,
                attemptId: attempt.id,
                providerThread,
              });
              assert.isDefined(claim.revalidateCheckout);
              yield* claim.revalidateCheckout!(cwd);
              yield* fs.rename(cwd, `${cwd}-displaced`);
              yield* fs.makeDirectory(cwd);
              const refusal = yield* Effect.flip(claim.revalidateCheckout!(cwd));
              refusals.push(refusal.message);
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectWorker.OrchestrationEffectExecutionError({
                    effectId: row.id,
                    effectType: row.request.type,
                    cause,
                  }),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.isTrue(yield* worker.runOnce());
          assert.isFalse(yield* worker.runOnce());
        }).pipe(Effect.provide(EffectWorker.layer.pipe(Layer.provide(executor))));
        assert.lengthOf(refusals, 1);
        assert.include(refusals[0], "The checkout no longer matches the original start.");
      }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect.each([
    "claimed",
    "missing outbox row",
    "missing receipt",
    "missing event",
    "pruned history",
    "conflicting message",
    "native guard",
    "control hold",
  ] as const)("refuses to resend when a replacement has %s", (scenario) =>
    Effect.gen(function* () {
      const { run, original, birth } = yield* seedUnattendedStart("mcp");
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(initialTime + 1);
      assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
      const replacement = (yield* outbox.listByThreadId(run.threadId)).find(
        (row) => row.status === "pending",
      );
      assert.isDefined(replacement);
      const effectId = replacement!.id;
      const reconciliationId = effectId.slice(`effect:restart-resend:${run.id}:`.length);
      switch (scenario) {
        case "claimed": {
          const claimed = yield* outbox.claimNext({ workerId: "interrupted-before-run-start" });
          assert.equal(Option.getOrUndefined(claimed)?.id, effectId);
          break;
        }
        case "missing outbox row":
          yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = ${effectId}`;
          break;
        case "missing receipt":
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${reconciliationId}`;
          break;
        case "missing event":
          yield* sql`DELETE FROM orchestration_events
          WHERE command_id = ${reconciliationId} AND event_type = 'run.updated'`;
          break;
        case "pruned history":
          yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${EVENT_LOG_PRUNED_THROUGH_PROJECTION}, 1, ${birth.receipt.resultSequence},
            ${DateTime.formatIso(birth.receipt.acceptedAt)})`;
          break;
        case "conflicting message":
          yield* sql`UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.userMessageId', 'message:other')
          WHERE command_id = ${reconciliationId} AND event_type = 'run.updated'`;
          break;
        case "native guard":
          yield* sql`UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_object('request', json(payload_json),
            'nativeCreationExecutionReference', json_object(
              'version', 2, 'claimId', 'native-claim', 'stageCommandId', ${original.commandId},
              'stage', 'native_command', 'effectId', effect_id
            ))
          WHERE effect_id = ${effectId}`;
          break;
        case "control hold":
          yield* (yield* Control.ControlAdmission).holdStartup({
            instanceId: run.providerInstanceId,
            threadId: run.threadId,
            nativeThreadId: "native:unknown-outcome",
            producer: null,
          });
          break;
      }
      yield* TestClock.setTime(initialTime + 2);
      assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 1);
      const rows = yield* outbox.listByThreadId(run.threadId);
      assert.isTrue(rows.every((row) => row.status === "cancelled"));
      assert.isTrue(rows.every((row) => row.id === original.id || row.id === effectId));
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal((yield* projection.getRun(run.threadId, run.id))?.status, "cancelled");
    }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect("rolls back the recovery receipt and events when the replacement write fails", () =>
    Effect.gen(function* () {
      const { run, original } = yield* seedUnattendedStart("mcp");
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER fail_recovery_outbox
      BEFORE INSERT ON orchestration_v2_effect_outbox
      WHEN NEW.command_id LIKE 'command:restart-resend:%'
      BEGIN SELECT RAISE(ABORT, 'replacement write failed'); END`;
      yield* TestClock.setTime(initialTime + 1);
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const commandId = CommandId.make(
        `command:runtime-reconcile:startup:${run.threadId}:${timestamp}`,
      );
      yield* recovery.reconcile("startup").pipe(Effect.flip);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
      const events = yield* sql`SELECT 1 FROM orchestration_events WHERE command_id = ${commandId}`;
      assert.lengthOf(events, 0);
      const rows = yield* outbox.listByThreadId(run.threadId);
      assert.lengthOf(rows, 1);
      assert.deepInclude(rows[0], { id: original.id, status: "cancelled", attemptCount: 0 });

      yield* sql`DROP TRIGGER fail_recovery_outbox`;
      assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
      assert.isTrue(Option.isSome(yield* receipts.getByCommandId(commandId)));
      const recovered = yield* outbox.listByThreadId(run.threadId);
      assert.lengthOf(
        recovered.filter((row) => row.status === "pending"),
        1,
      );
    }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  const plannedRestart = Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    yield* TestClock.adjust("1 second");
    yield* recovery.recover;
    yield* TestClock.adjust("1 second");
  });
  const firstMessageState = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const current = yield* projections.getRun(run.threadId, run.id);
    const starts = (yield* outbox.listByThreadId(run.threadId)).filter(
      ({ status, request }) => status === "pending" && request.type === "provider-turn.start",
    );
    return {
      status: current?.status,
      held: current?.queueHeld ?? false,
      pendingStarts: starts.length,
    };
  });
  const claimStart = (workerId: string) =>
    Effect.flatMap(EffectOutbox.EffectOutboxV2, (outbox) =>
      outbox.claimNext({ workerId, lane: "turns" }),
    );

  it.effect("sends a user's first message once after a planned restart, and never again", () =>
    Effect.gen(function* () {
      const { run } = yield* seedUnattendedStart("user");
      yield* plannedRestart;
      assert.deepEqual(yield* firstMessageState(run), {
        status: "starting",
        held: false,
        pendingStarts: 1,
      });
      const start = Option.getOrThrow(yield* claimStart("first-message"));
      assert.deepEqual(start.request, { type: "provider-turn.start", runId: run.id });
      assert.isTrue(Option.isNone(yield* claimStart("first-message-again")));

      // Once a worker takes the start, nothing proves the provider missed the message.
      yield* plannedRestart;
      assert.deepEqual(yield* firstMessageState(run), {
        status: "cancelled",
        held: false,
        pendingStarts: 0,
      });
    }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  it.effect("holds a user's first message after three planned restarts sent it in vain", () =>
    Effect.gen(function* () {
      const { run } = yield* seedUnattendedStart("user");
      for (let restart = 0; restart < 3; restart++) {
        yield* plannedRestart;
        assert.deepEqual(yield* firstMessageState(run), {
          status: "starting",
          held: false,
          pendingStarts: 1,
        });
      }
      yield* plannedRestart;
      assert.deepEqual(yield* firstMessageState(run), {
        status: "queued",
        held: true,
        pendingStarts: 0,
      });
    }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  const heldFirstMessage = { status: "queued", held: true, pendingStarts: 0 } as const;
  const cancelledFirstMessage = { status: "cancelled", held: false, pendingStarts: 0 } as const;
  it.effect.each([
    { scenario: "a crash", expected: heldFirstMessage },
    { scenario: "a crash after the resend", expected: heldFirstMessage },
    { scenario: "a crash after a worker took the resend", expected: cancelledFirstMessage },
    { scenario: "a quit over five minutes ago", expected: heldFirstMessage },
    { scenario: "a Stop", expected: heldFirstMessage },
    { scenario: "a started run", expected: cancelledFirstMessage },
    { scenario: "a follow-up run", expected: heldFirstMessage },
    { scenario: "continuation turned off", expected: heldFirstMessage },
    { scenario: "continuation turned off during the restart", expected: heldFirstMessage },
    { scenario: "a checkout replaced during the restart", expected: cancelledFirstMessage },
  ] as const)(
    "does not send a user's first message again after $scenario",
    ({ scenario, expected }) =>
      Effect.gen(function* () {
        const { run, cwd } = yield* seedUnattendedStart("user", scenario === "a follow-up run");
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const shutDown = recovery.prepareForShutdown.pipe(
          Effect.andThen(recovery.reconcile("shutdown")),
          Effect.andThen(TestClock.adjust("1 second")),
        );
        const now = yield* DateTime.now;
        const event = {
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          id: EventId.make("event:first-message:cut"),
        };
        switch (scenario) {
          case "a crash":
            break;
          case "a crash after the resend":
            yield* plannedRestart;
            break;
          case "a crash after a worker took the resend":
            yield* plannedRestart;
            assert.isTrue(Option.isSome(yield* claimStart("cut-before-the-provider")));
            break;
          case "a quit over five minutes ago":
            yield* shutDown;
            yield* TestClock.adjust("6 minutes");
            break;
          case "a Stop":
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  ...event,
                  type: "turn-item.updated",
                  payload: {
                    id: TurnItemId.make("item:first-message:stop"),
                    type: "run_interrupt_request",
                    threadId: run.threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: run.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 200,
                    status: "completed",
                    title: "Interrupt requested",
                    message: "Stop",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            yield* shutDown;
            break;
          case "a started run":
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  ...event,
                  type: "run.updated",
                  payload: { ...run, status: "running", startedAt: now },
                },
              ],
            });
            yield* shutDown;
            break;
          case "a follow-up run":
            yield* shutDown;
            break;
          case "continuation turned off":
            yield* settings.updateSettings({ continueThreadsAfterServerUpdate: false });
            yield* shutDown;
            break;
          case "continuation turned off during the restart":
            yield* shutDown;
            yield* settings.updateSettings({ continueThreadsAfterServerUpdate: false });
            break;
          case "a checkout replaced during the restart": {
            yield* shutDown;
            const fs = yield* FileSystem.FileSystem;
            yield* fs.rename(cwd, `${cwd}-displaced`);
            yield* fs.makeDirectory(cwd);
            break;
          }
        }
        yield* recovery.recover;
        assert.deepEqual(yield* firstMessageState(run), expected);
      }).pipe(Effect.provide(Layer.fresh(unattendedRecoveryLayer))),
  );

  // Starts a crash cut while the server was handing a queued, steered or continued message over.
  const cutFixture = workModeFixture();
  const cutDriver = ProviderDriverKind.make("codex");
  const cutAdapter = {
    instanceId,
    driver: cutDriver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return yield* Replay.withReplayThreadPublication(input, {
          instanceId,
          driver: cutDriver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            ...cutFixture.providerSessions[0]!,
            id: input.providerSessionId,
            createdAt: now,
            updatedAt: now,
          },
          events: Stream.never,
          ensureThread: () => Effect.die("unused"),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: () => Effect.die("unused"),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        });
      }),
  } as ProviderAdapter.ProviderAdapter["Service"];

  /** One boot of the server on the shared database. No worker runs, so a test owns every claim. */
  const boot = (name: string, restarted: boolean) =>
    Layer.unwrap(
      Effect.map(SqlClient.SqlClient, (sql) =>
        Replay.layerWithRegistryAndServices({ name }, AdapterRegistry.layerSingle(cutAdapter), {
          databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
          runEffectWorker: false,
          recoverOnStartup: restarted,
        }),
      ),
    );

  /** Runs `before`, drops every service as a crash does, then recovers on the persisted rows. */
  const crash = <A, E, R, B, F, S>(
    name: string,
    before: Effect.Effect<A, E, R>,
    after: (seeded: A) => Effect.Effect<B, F, S>,
  ) =>
    Effect.gen(function* () {
      const seeded = yield* before.pipe(Effect.provide(boot(name, false)), Effect.scoped);
      return yield* after(seeded).pipe(Effect.provide(boot(name, true)), Effect.scoped);
    }).pipe(Effect.provide(Layer.fresh(SqlitePersistence.layerMemory)));

  const waitForRun = Effect.fn("waitForRun")(function* (
    runId: RunId,
    status: OrchestrationV2Run["status"],
  ) {
    const sink = yield* EventSink.EventSinkV2;
    const sequence = yield* sink.latestSequence({ threadId });
    const current = yield* readRun(runId);
    if (current.status === status) return current;
    yield* sink.stream({ threadId, afterSequence: sequence }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.runHead,
      Effect.timeout("10 seconds"),
    );
    return yield* readRun(runId);
  });

  const claimCutStart = Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    return Option.getOrThrow(
      yield* outbox.claimNext({ workerId: "cut-before-the-provider", lane: "turns" }),
    );
  });
  const startEffects = (runId: RunId) =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      return (yield* outbox.listByThreadId(threadId)).filter(
        ({ request }) =>
          (request.type === "provider-turn.start" || request.type === "provider-turn.restart") &&
          request.runId === runId,
      );
    });
  /** Retire the first run's own start so the next claim takes the run under test. */
  const settleFirstStart = Effect.gen(function* () {
    const claimed = yield* claimCutStart;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_effect_outbox
    SET status = 'succeeded', lease_owner = NULL, completed_at = created_at
    WHERE effect_id = ${claimed.id}`;
  });

  const shownMessages = (projection: OrchestrationV2ThreadProjection, messageId: string) =>
    projection.visibleTurnItems.filter(
      ({ item }) => item.type === "user_message" && item.messageId === messageId,
    );
  const shownNotices = (projection: OrchestrationV2ThreadProjection, runId: RunId) =>
    projection.visibleTurnItems.flatMap(({ item }) =>
      item.type === "system_notice" && item.runId === runId ? [item.title] : [],
    );
  const searchable = (text: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly messageId: string }>`${ThreadSearch.messageHitsQuery(sql, {
        match: `"${text}"`,
        cjkMatch: null,
        substrings: "[]",
        shortSpellings: "[]",
        hitLimit: 20,
        projectIds: null,
        excludedThreadIds: "[]",
      })}`;
      return rows.map(({ messageId }) => messageId);
    });

  /** Search joins the thread's project, which these event-only threads otherwise lack. */
  const seedProject = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.formatIso(yield* DateTime.now);
    const { projectId } = cutFixture.thread;
    yield* sql`INSERT INTO projection_projects (
      project_id, title, has_custom_title, workspace_root, default_model_selection_json,
      default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
      tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, ${projectId}, 0, '/workspace', NULL,
      'local', 0, NULL, NULL, '[]', '[]', NULL, NULL, ${at}, ${at}, NULL
    )`;
  });

  const promoteSecond = Effect.gen(function* () {
    yield* seedProject;
    yield* seedThread();
    const first = yield* send("alpha", "the owner");
    const second = yield* send("bravo", "the owner");
    const withdrawn = yield* send("charlie", "the owner");
    yield* dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel:charlie"),
      threadId,
      runId: withdrawn.id,
    });
    yield* settleFirstStart;
    yield* complete(first.id);
    const promoted = yield* waitForRun(second.id, "starting");
    assert.isNull(promoted.startedAt);
    assert.equal((yield* readRun(withdrawn.id)).status, "cancelled");
    return { first, second, withdrawn };
  });

  it.live("shows a queued prompt the server lost after a worker claimed its start", () =>
    crash(
      "interrupted-prompt-claimed",
      promoteSecond.pipe(Effect.tap(() => claimCutStart)),
      ({ second, withdrawn }) =>
        Effect.gen(function* () {
          const projection = yield* read;
          assert.equal(projection.runs.find(({ id }) => id === second.id)?.status, "cancelled");
          assert.lengthOf(shownMessages(projection, "bravo"), 1);
          assert.deepEqual(shownNotices(projection, second.id), [UNCONFIRMED_PROMPT_TITLE]);
          assert.deepEqual(yield* searchable("bravo"), ["bravo"]);

          // Nobody sends it again.
          assert.isEmpty(
            (yield* startEffects(second.id)).filter(({ status }) => status === "pending"),
          );
          assert.lengthOf(projection.runs, 3);

          // A prompt the user withdrew stays out of the conversation.
          assert.isEmpty(shownMessages(projection, "charlie"));
          assert.isEmpty(shownNotices(projection, withdrawn.id));
          assert.isEmpty(yield* searchable("charlie"));
        }),
    ),
  );

  it.live("keeps a stopped prompt hidden when the crash also cut its start", () =>
    crash(
      "interrupted-prompt-stopped",
      Effect.gen(function* () {
        const seeded = yield* promoteSecond;
        yield* claimCutStart;
        const now = yield* DateTime.now;
        const run = yield* readRun(seeded.second.id);
        yield* record(
          [
            {
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make("item:bravo:stop"),
                type: "run_interrupt_request",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 900,
                status: "completed",
                title: "Interrupt requested",
                message: "Stop",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
          run.id,
        );
        return seeded;
      }),
      ({ second }) =>
        Effect.gen(function* () {
          const projection = yield* read;
          assert.equal(projection.runs.find(({ id }) => id === second.id)?.status, "cancelled");
          assert.isEmpty(shownMessages(projection, "bravo"));
          assert.notInclude(shownNotices(projection, second.id), UNCONFIRMED_PROMPT_TITLE);
        }),
    ),
  );

  /** A live first turn that a user's message restarts in place. */
  const restartFirst = Effect.gen(function* () {
    yield* seedThread();
    const first = yield* send("alpha", "the owner");
    yield* settleFirstStart;
    const now = yield* DateTime.now;
    const projection = yield* read;
    const attempt = projection.attempts.find(({ id }) => id === first.activeAttemptId)!;
    const providerThread = projection.providerThreads.find(
      ({ id }) => id === first.providerThreadId,
    )!;
    const node = projection.nodes.find(({ id }) => id === first.rootNodeId)!;
    yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).open({
      threadId,
      providerSessionId: providerThread.providerSessionId!,
      modelSelection: first.modelSelection,
      revalidateStartAdmission: Effect.void,
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      },
    });
    yield* record(
      [
        {
          type: "provider-thread.updated",
          payload: {
            ...providerThread,
            nativeThreadRef: cutFixture.providerThreads[0]!.nativeThreadRef,
            status: "active",
            updatedAt: now,
          },
        },
        { type: "run.updated", payload: { ...first, status: "running", startedAt: now } },
        {
          type: "run-attempt.updated",
          payload: {
            ...attempt,
            status: "running",
            startedAt: now,
            providerTurnId: providerTurn.id,
          },
        },
        { type: "node.updated", payload: { ...node, status: "running", startedAt: now } },
        {
          type: "provider-turn.updated",
          payload: {
            ...providerTurn,
            providerThreadId: providerThread.id,
            nodeId: node.id,
            runAttemptId: attempt.id,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        },
      ],
      first.id,
    );
    yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:delta"),
      threadId,
      messageId: MessageId.make("delta"),
      text: "delta",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "restart_active", targetRunId: first.id },
    });
    const restarted = yield* read;
    const run = restarted.runs.find(({ id }) => id === first.id)!;
    assert.equal(run.status, "starting");
    assert.equal(run.userMessageId, "delta");
    assert.isNotNull(run.startedAt);
    assert.equal(
      restarted.attempts.find(({ id }) => id === run.activeAttemptId)?.reason,
      "steering_restart",
    );
    return run;
  });

  it.live("holds a steering restart no worker claimed as one queued message", () =>
    crash("steering-restart-unclaimed", restartFirst, (run) =>
      Effect.gen(function* () {
        const projection = yield* read;
        assert.equal(projection.runs.find(({ id }) => id === run.id)?.status, "cancelled");
        const queued = projection.runs.filter(({ status }) => status === "queued");
        assert.lengthOf(queued, 1);
        assert.equal(queued[0]?.userMessageId, "delta");
        assert.isTrue(queued[0]?.queueHeld);
        assert.equal(projection.messages.find(({ id }) => id === "delta")?.runId, queued[0]?.id);
        // The turn it replaced keeps its own prompt in the conversation.
        assert.lengthOf(shownMessages(projection, "alpha"), 1);
        assert.isEmpty(shownMessages(projection, "delta"));
        assert.isEmpty((yield* startEffects(run.id)).filter(({ status }) => status === "pending"));
      }),
    ),
  );

  it.live.each([
    ["upstream's pruning pass", null],
    ["the attempt's birth", "run-attempt.created"],
    ["the message it carried", "message.updated"],
    ["the command's last event", "last"],
  ] as const)(
    "shows an unclaimed steering restart as not confirmed once the event log lost %s",
    ([, lost]) =>
      crash(
        `steering-restart-pruned-${lost}`,
        restartFirst.pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              if (lost === null) {
                const sink = yield* EventSink.EventSinkV2;
                const pruned = yield* pruneEventLogLikeUpstream(yield* sink.latestSequence());
                assert.isNotEmpty(pruned);
                return;
              }
              const removed = yield* sql`DELETE FROM orchestration_events WHERE sequence = (
              SELECT MAX(sequence) FROM orchestration_events
              WHERE command_id = 'send:delta' AND (${lost} = 'last' OR event_type = ${lost})
            ) RETURNING sequence`;
              assert.lengthOf(removed, 1);
            }),
          ),
        ),
        (run) =>
          Effect.gen(function* () {
            const projection = yield* read;
            assert.lengthOf(projection.runs, 1);
            assert.equal(projection.runs[0]?.status, "cancelled");
            assert.lengthOf(shownMessages(projection, "delta"), 1);
            assert.deepEqual(shownNotices(projection, run.id), [UNCONFIRMED_PROMPT_TITLE]);
            assert.isEmpty(
              (yield* startEffects(run.id)).filter(({ status }) => status === "pending"),
            );
          }),
      ),
  );

  it.live("does not queue a steering restart again once a worker claimed it", () =>
    crash("steering-restart-claimed", restartFirst.pipe(Effect.tap(() => claimCutStart)), (run) =>
      Effect.gen(function* () {
        const projection = yield* read;
        assert.lengthOf(projection.runs, 1);
        assert.equal(projection.runs[0]?.status, "cancelled");
        assert.lengthOf(shownMessages(projection, "delta"), 1);
        assert.deepEqual(shownNotices(projection, run.id), [UNCONFIRMED_PROMPT_TITLE]);
      }),
    ),
  );

  const promoteHandoffResume = Effect.gen(function* () {
    yield* seedThread();
    const caller = yield* send("alpha", "the owner");
    const messageId = resumeMessageId("handoff");
    yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:resume"),
      threadId,
      messageId,
      text: "The workspace changed. Continue.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "Resumed thread",
        sourceRunId: caller.id,
      },
      dispatchMode: { type: "queue_after_active" },
    });
    const resume = (yield* read).runs.find(({ userMessageId }) => userMessageId === messageId)!;
    yield* settleFirstStart;
    yield* complete(caller.id);
    yield* waitForRun(resume.id, "starting");
    return resume;
  });

  it.live("starts a promoted workspace continuation again when no worker claimed it", () =>
    crash("handoff-resume-unclaimed", promoteHandoffResume, (resume) =>
      Effect.gen(function* () {
        const projection = yield* read;
        assert.lengthOf(projection.runs, 2);
        const run = projection.runs.find(({ id }) => id === resume.id)!;
        assert.equal(run.status, "starting");
        assert.notEqual(run.queueHeld, true);
        const starts = yield* startEffects(run.id);
        assert.sameDeepMembers(
          starts.map(({ status, attemptCount }) => ({ status, attemptCount })),
          [
            { status: "cancelled", attemptCount: 0 },
            { status: "pending", attemptCount: 0 },
          ],
        );
      }),
    ),
  );

  it.live("does not repeat a promoted workspace continuation a worker claimed", () =>
    crash(
      "handoff-resume-claimed",
      promoteHandoffResume.pipe(Effect.tap(() => claimCutStart)),
      (resume) =>
        Effect.gen(function* () {
          const projection = yield* read;
          assert.equal(projection.runs.find(({ id }) => id === resume.id)?.status, "cancelled");
          assert.isEmpty(
            (yield* startEffects(resume.id)).filter(({ status }) => status === "pending"),
          );
        }),
    ),
  );
});
