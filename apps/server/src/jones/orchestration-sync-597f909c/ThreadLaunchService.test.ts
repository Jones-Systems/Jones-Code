// Jones coverage from the Jones version of orchestration-v2/ThreadLaunchService.test.ts. Upstream pruned that suite
// in 597f909ce78f; the cases here assert Jones behavior.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream
   pruned; migrate them to Story before adding cases. */
import { readTaskSendReceipt } from "../remoteDelegation/SendProof.ts";
import { acceptDelegatedTaskStop } from "../remoteDelegation/StopIngress.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import {
  cancelDelegatedLaunch,
  reconcileDelegatedLaunchCancellation,
} from "../remoteDelegation/LaunchCancellation.ts";
import {
  RemoteAdmissionIntake,
  RemoteAdmissionIntakeError,
} from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import { recoveryNamespaceIdentities } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import * as RemoteSendReceipts from "../orchestration/RemoteSendReceiptStore.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../config.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RunAttemptId,
  ProjectId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  EventId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_RECONCILIATION_CODE,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TerminalError } from "@t3tools/contracts/terminal";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { makeCommandObservationQuery } from "../../orchestration-v2/CommandObservation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ConversationPolicy from "../conversationWorkspace/ConversationPolicy.ts";
import {
  AutoLaunchIntent,
  autoLaunchRequest,
  withAccountLaunchBinding,
} from "../accountRouting/accountBinding.ts";
import { makeAutoLaunchResolver } from "../accountRouting/launchIngress.ts";
import * as ProviderInstances from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { legacyBootstrapCreateCommandId } from "../../orchestration-v2/LegacyBootstrap.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
  type TaskFoldersTestState,
} from "../../workspace/TaskFolders.testkit.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "../../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySessions from "../../provider/AcpRegistrySessions.ts";
import * as AgentSessionImporter from "../../project/AgentSessionImporter.ts";
import { type ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const projectId = taskFoldersTestProjectId;
const otherProjectId = ProjectId.make("project:launch-other");
const _encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const _dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const _claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

// The plain close overload: launch fixtures never issue legacy terminal control.
type CloseTerminal = (
  input: Parameters<TerminalManager.TerminalManager["Service"]["close"]>[0],
) => Effect.Effect<void, TerminalError>;

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly closeTerminal?: CloseTerminal;
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly conversationLayer?: Layer.Layer<ConversationPolicy.ConversationPolicy>;
  readonly conversationDriver?: "cursor";
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  // The replay runtime also exposes its own settings and receipts; the test's are provided first
  // so they are the ones thread management reads.
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
    Layer.provide(layerDatabase),
    Layer.provide(layerOrchestrator),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const branches = new Map<string, string>();
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn<CloseTerminal>(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerSingleCheckoutTaskFolders = Layer.unwrap(
    Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
      Layer.mock(TaskFolders.TaskFolders)({
        plan: () => Effect.succeed(null),
        find: () => Effect.succeed(null),
        removeForProjectFolder: (input) =>
          threads.getShellSnapshot({ worktreePath: input.path }).pipe(
            Effect.orDie,
            Effect.flatMap((snapshot) =>
              [...snapshot.threads, ...snapshot.archivedThreads].some(
                (thread) => thread.worktreePath === input.path,
              )
                ? Effect.fail(
                    new TaskFolderError({
                      operation: "remove",
                      detail: "another thread has a workspace binding here",
                    }),
                  )
                : removeWorktree(input),
            ),
          ),
      }),
    ),
  ).pipe(Layer.provide(layerThreadManagement));
  const layerExternalServices = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree: (input, options) =>
        createWorktree(input, options).pipe(
          Effect.tap(({ worktree }) =>
            Effect.sync(() => branches.set(worktree.path, worktree.refName)),
          ),
        ),
      renameBranch: (input) =>
        renameBranch(input).pipe(
          Effect.tap(({ branch }) => Effect.sync(() => branches.set(input.cwd, branch))),
        ),
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      prepareWorktreeCheckout: () => Effect.succeed(Effect.succeed(null)),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: (cwd) => Effect.succeed(branches.get(cwd) ?? null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ?? layerSingleCheckoutTaskFolders,
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layerProduction.pipe(
    Layer.provide(options.conversationLayer ?? Layer.empty),
    Layer.provide(
      Layer.mock(ProviderInstances.ProviderInstanceRegistry)({
        getCatalogSource: () => undefined,
        getInstance: () =>
          Effect.succeed({ driverKind: options.conversationDriver ?? "codex" } as never),
      }),
    ),
    Layer.provide(
      // The replay runtime also exposes its stub thread management and settings, so it
      // merges first and the launch's own services merged after it take precedence.
      Layer.mergeAll(
        layerOrchestrator,
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerDatabase,
        layerOutbox,
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        layerIdAllocatorWithRandom,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = Layer.fresh(ThreadTitleRegeneration.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
      // The same memoized receipt store and event sink the launch service records through.
      layerReceipts,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      Layer.effect(EventSink.EventSinkV2, EventSink.EventSinkV2).pipe(
        Layer.provide(layerOrchestrator),
      ),
    ),
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

const forkSideChat = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sourceThreadId: ThreadId,
  suffix: string,
) => {
  const targetThreadId = ThreadId.make(`thread:side-chat:${suffix}`);
  return threads
    .dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`fork:side-chat:${suffix}`),
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.as(targetThreadId));
};

const linkedLaunchStates = [
  "started",
  "absent",
  "shell",
  "held",
  "control-pending",
  "control-failed",
  "failed-app-live-turn",
  "pruned-combined",
  "pruned-split",
  "replaced-follow-up",
  "in-place-restart-follow-up",
] as const;

it.effect.each(linkedLaunchStates)(
  "reconciles a delegated launch with %s receiver evidence",
  (state) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const origin = {
        sessionId: "mcp-session:linked",
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent"),
      };
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:receiver"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: `client:${origin.sessionId}`,
        thread: undefined,
        client: {
          sessionId: origin.sessionId,
          label: "Linked laptop",
          access: "full-access",
          linked: true,
          remoteOrigin: {
            schemaVersion: "t3.linked-message-origin/v1",
            linkSessionId: origin.sessionId,
            environmentId: origin.environmentId,
            thread: { threadId: origin.threadId, title: "Parent" },
          },
        },
      };

      const clientRequestId = "delegated-receiver";
      const { hashed } = recoveryNamespaceIdentities(scope.requestNamespace, clientRequestId);
      const launchId = CommandId.make(hashed);
      const threadId = ThreadId.make(launchId);
      const shell = {
        ...launchInput({ command: launchId, thread: threadId }),
        // Current agent launches use split dispatch. Exercise the retained combined format too.
        createdBy: state === "pruned-combined" ? ("user" as const) : ("agent" as const),
        creationSource: "mcp" as const,
        linkOrigin: { sessionId: origin.sessionId, label: "Linked laptop" },
        delegatedFrom: {
          environmentId: origin.environmentId,
          threadId: origin.threadId,
          title: "Parent",
        },
      };
      const prompt = {
        ...shell,
        initialMessage: {
          messageId: MessageId.make(launchId),
          text: "First message",
          attachments: [],
        },
      };
      const pruned = state === "pruned-combined" || state === "pruned-split";
      const liveAfterFailure = state === "failed-app-live-turn";
      const starts =
        state === "started" ||
        state === "control-pending" ||
        state === "control-failed" ||
        state === "replaced-follow-up" ||
        state === "in-place-restart-follow-up" ||
        liveAfterFailure ||
        pruned;
      if (state === "pruned-split") yield* launches.launch(shell);
      if (state === "shell" || starts) yield* launches.launch(starts ? prompt : shell);
      const heldAt = "2026-11-29T00:00:00.000Z";
      if (state === "held") {
        const envelope = JSON.stringify({
          operation: "t3_thread_launch",
          target: { projectId },
          payload: { params: { clientRequestId, delegatedFrom: shell.delegatedFrom } },
        });
        for (const sessionId of [origin.sessionId, "mcp-session:foreign"]) {
          yield* sql`INSERT INTO jones_remote_admissions
              (id, client_id, idempotency_key, request_digest, binding_digest, envelope_json, status, created_at, updated_at)
              VALUES (${sessionId}, ${sessionId}, ${clientRequestId}, 'fixture', 'digest', ${envelope}, 'held', ${heldAt}, ${heldAt})`;
        }
      }
      let withdrawals = 0;
      let failWithdrawal = state === "held";
      const resolve = cancelDelegatedLaunch({ clientRequestId, projectId }).pipe(
        Effect.provideService(McpInvocationContext, scope),
        Effect.provide(
          Layer.mock(RemoteAdmissionIntake)({
            isLiveClaim: () => false,
            register: () => undefined,
            withdraw: ({ id, bindingDigest }, session) =>
              sql`UPDATE jones_remote_admissions SET status = 'cancelled' WHERE id = ${id}`.pipe(
                Effect.orDie,
                Effect.flatMap(() => {
                  if (!failWithdrawal) return Effect.void;
                  failWithdrawal = false;
                  return Effect.fail(
                    new RemoteAdmissionIntakeError({
                      cause: "Synthetic withdrawal rollback",
                    }),
                  );
                }),
                Effect.map(() => {
                  assert.equal(id, origin.sessionId);
                  assert.equal(session, origin.sessionId);
                  assert.equal(bindingDigest, "digest");
                  withdrawals++;
                  return {
                    id,
                    bindingDigest,
                    status: "cancelled" as const,
                    commandId: null,
                    createdAt: heldAt,
                    updatedAt: heldAt,
                  };
                }),
              ),
          }),
        ),
      );
      if (state === "held") {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(resolve)));
        assert.isEmpty(yield* sql`SELECT 1 FROM jones_delegated_launch_fences`);
        assert.deepEqual(
          yield* sql`SELECT status FROM jones_remote_admissions WHERE client_id=${origin.sessionId}`,
          [{ status: "held" }],
        );
      }
      if (pruned) {
        const carrier = state === "pruned-split" ? `${launchId}:initial-message` : launchId;
        const deleted = yield* sql`DELETE FROM orchestration_events
          WHERE command_id = ${carrier} AND event_type IN ('run.created', 'message.updated')
          RETURNING event_type`;
        assert.lengthOf(deleted, 2);
        if (state === "pruned-combined")
          assert.deepEqual(
            yield* sql`SELECT 1 AS retained FROM orchestration_events AS event
              JOIN orchestration_command_receipts AS receipt ON receipt.command_id = event.command_id
                AND receipt.result_sequence = event.sequence
              WHERE event.command_id = ${launchId}
                AND EXISTS (SELECT 1 FROM orchestration_events
                  WHERE command_id = event.command_id AND event_type = 'thread.created')`,
            [{ retained: 1 }],
          );
      }
      const resolved = yield* resolve;
      assert.deepEqual(yield* resolve, resolved);
      if (pruned) {
        assert.deepEqual(resolved, { state: "unknown", projectId });
        assert.isEmpty(yield* sql`SELECT 1 FROM jones_delegated_launch_fences`);
      }
      assert.equal(withdrawals, state === "held" ? 1 : 0);
      if (state === "held") {
        const [foreign] = yield* sql<{ status: string }>`SELECT status FROM jones_remote_admissions
            WHERE client_id = 'mcp-session:foreign'`;
        assert.equal(foreign?.status, "held");
      }
      const navigation =
        yield* sql`SELECT 1 FROM jones_thread_links WHERE kind = 'launch' AND to_thread_id = ${threadId}`;
      assert.lengthOf(navigation, 0);
      if (starts) {
        const { runs, providerThreads, attempts } = yield* threads.getThreadProjection(threadId);
        const pendingControl =
          state === "control-pending" || state === "control-failed" || liveAfterFailure;
        if (pendingControl) {
          const run = runs[0]!;
          const providerThread = providerThreads.find(({ id }) => id === run.providerThreadId)!;
          const now = yield* DateTime.now;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const attempt = attempts.find(({ id }) => id === run.activeAttemptId)!;
          const turnId = ProviderTurnId.make("turn:scoped-stop:provider");
          if (!liveAfterFailure)
            yield* projections.apply({
              id: EventId.make("event:scoped-stop:background"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: [
                  { taskId: "owned-background", kind: "command", runId: run.id },
                ],
              },
            });
          yield* projections.apply({
            id: EventId.make("event:scoped-stop:provider-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: turnId,
              providerThreadId: providerThread.id,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              ordinal: 1,
              nativeTurnRef: null,
              status: liveAfterFailure ? "running" : "completed",
              startedAt: now,
              completedAt: liveAfterFailure ? null : now,
            },
          });
          yield* projections.apply({
            id: EventId.make("event:scoped-stop:terminal-attempt"),
            type: "run-attempt.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...attempt,
              startedAt: now,
              completedAt: now,
              status: liveAfterFailure ? "failed" : "completed",
              providerTurnId: turnId,
              providerSettlement: liveAfterFailure
                ? null
                : {
                    runAttemptId: attempt.id,
                    providerTurnId: turnId,
                    status: "completed",
                    completedAt: now,
                  },
            },
          });
          yield* projections.apply({
            id: EventId.make("event:scoped-stop:completed-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...run,
              status: liveAfterFailure ? "failed" : "completed",
              completedAt: now,
            },
          });
        }
        if (!pruned)
          assert.deepEqual(resolved, { state: "started", projectId, threadId, runId: runs[0]!.id });
        assert.lengthOf(runs, 1);
        assert.deepEqual(
          yield* reconcileDelegatedLaunchCancellation(
            [launchId],
            {
              ...origin,
              threadId: ThreadId.make("thread:other-origin"),
            },
            projectId,
          ),
          { state: "unknown", projectId },
        );
        if (state === "replaced-follow-up" || state === "in-place-restart-follow-up") {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const before = yield* threads.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make("event:owned-stop:first-run-completed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...runs[0]!, status: "completed", completedAt: now },
          });
          const clientRequestId = "exact-follow-up";
          const { requestNamespace } = scope;
          const messageId = RemoteSendReceipts.messageIdFor(requestNamespace, clientRequestId);
          const commandId = RemoteSendReceipts.commandIdFor(requestNamespace, clientRequestId);
          const requestDigest = "a".repeat(64);
          const threadCreatedAt = DateTime.formatIso(before.thread.createdAt);
          const inPlace = state === "in-place-restart-follow-up";
          const capture: RemoteSendReceipts.SendCommitContext = {
            commandId,
            originNamespace: requestNamespace,
            clientRequestId,
            requestDigest,
            threadId,
            messageId,
            expectedThreadCreatedAt: threadCreatedAt,
            mode: inPlace ? "restart" : "separate_turn",
          };
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId,
              messageId,
              text: "Owned follow-up",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: origin.environmentId,
                threadId: origin.threadId,
                title: "Parent",
              },
            })
            .pipe(
              Effect.provideService(RemoteSendReceipts.SendCommit, inPlace ? undefined : capture),
            );
          const after = yield* threads.getThreadProjection(threadId);
          const run = after.runs.find((candidate) => candidate.userMessageId === messageId)!;
          const original = after.attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
          if (inPlace) {
            // Model the persisted form of a SEND accepted as a same-run restart.
            const receipts = RemoteSendReceipts.makeRemoteSendReceiptStore(sql, () =>
              Effect.succeed(true),
            );
            yield* sql.withTransaction(
              receipts.record(capture, {
                threadId,
                messageId,
                runId: run.id,
                status: run.status,
                delivery: "restarted",
              }),
            );
            yield* projections.apply({
              id: EventId.make("event:owned-stop:captured-restart"),
              type: "run-attempt.updated",
              threadId,
              occurredAt: now,
              payload: { ...original, attemptOrdinal: 2, reason: "steering_restart" },
            });
            yield* projections.apply({
              id: EventId.make("event:owned-stop:unrelated-predecessor"),
              type: "run-attempt.created",
              threadId,
              occurredAt: now,
              payload: {
                ...original,
                id: RunAttemptId.make("attempt:unrelated-before-follow-up"),
                rootNodeId: NodeId.make("node:unrelated-before-follow-up"),
                startedAt: now,
                status: "superseded",
              },
            });
          }
          if (inPlace) {
            const proof = { clientRequestId, requestDigest, threadCreatedAt };
            const accepted = yield* readTaskSendReceipt(sql, scope, after.thread, run.id, proof);
            assert.equal(accepted?.messageId, messageId);
            const wrong = yield* readTaskSendReceipt(sql, scope, after.thread, run.id, {
              ...proof,
              requestDigest: "b".repeat(64),
            });
            assert.isUndefined(wrong);
            const current = { ...run, status: "completed" as const, completedAt: now };
            const applyRun = (suffix: string, payload: typeof run) =>
              projections.apply({
                id: EventId.make(`event:owned-result:run:${suffix}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload,
              });
            yield* applyRun("completed", current);
            const answer = (key: string, nodeId: NodeId, ordinal: number) =>
              projections.apply({
                id: EventId.make(`event:owned-result:${key}`),
                type: "turn-item.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:owned-result:${key}`),
                  threadId,
                  runId: run.id,
                  nodeId,
                  type: "assistant_message",
                  title: null,
                  ordinal,
                  status: "completed",
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  messageId: MessageId.make(`message:owned-result:${key}`),
                  text: key,
                  streaming: false,
                },
              });
            yield* answer("accepted", original.rootNodeId, 100);
            yield* answer("predecessor", NodeId.make("node:unrelated-before-follow-up"), 101);
            const wait = threads.waitForThread({
              projectId: after.thread.projectId,
              threadId,
              runId: run.id,
              timeoutMs: 20,
              untilDelegatedWorkSettled: true,
              delegatedResultForRunId: run.id,
              delegatedResultForSend: { messageId, origin },
            });
            const fiber = yield* Effect.forkScoped(wait);
            yield* TestClock.adjust("25 millis");
            const state = yield* Fiber.join(fiber);
            assert.equal(state.resultRun?.id, run.id);
            assert.equal(state.acceptedSend?.replyItemId, "item:owned-result:accepted");
            yield* applyRun("restore", run);
          }
          const replacement = {
            ...original,
            id: RunAttemptId.make("attempt:owned-stop:replacement"),
            rootNodeId: NodeId.make("node:owner-replacement"),
            attemptOrdinal: inPlace ? 3 : 2,
            reason: "steering_restart" as const,
          };
          yield* projections.apply({
            id: EventId.make("event:owned-stop:replacement-attempt"),
            type: "run-attempt.updated",
            threadId,
            occurredAt: now,
            payload: replacement,
          });
          const replacedRun = {
            ...run,
            userMessageId: MessageId.make("message:owner-replacement"),
            activeAttemptId: replacement.id,
            rootNodeId: replacement.rootNodeId,
          };
          const applyReplaced = (suffix: string, payload: typeof run) =>
            projections.apply({
              id: EventId.make(`event:owned-stop:replacement-run${suffix}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload,
            });
          yield* applyReplaced(":ended", {
            ...replacedRun,
            status: "completed",
            completedAt: now,
          });
          // The owner's restart ends the follow-up it replaced, without giving it an answer.
          const ending = yield* Effect.forkScoped(
            threads.waitForThread({
              projectId: after.thread.projectId,
              threadId,
              runId: run.id,
              timeoutMs: 20,
              untilDelegatedWorkSettled: true,
              delegatedResultForRunId: run.id,
              ...(inPlace ? { delegatedResultForSend: { messageId, origin } } : {}),
            }),
          );
          yield* TestClock.adjust("25 millis");
          const ended = yield* Fiber.join(ending);
          assert.isFalse(ended.timedOut);
          assert.equal(ended.resultRun?.status, "interrupted");
          if (inPlace) assert.equal(ended.acceptedSend?.messageId, messageId);
          // Naming no reply keeps every parent from reading the replacement's answer.
          assert.isNull(ended.acceptedSend?.replyItemId);
          yield* applyReplaced("", replacedRun);
          const input = {
            threadId,
            originalRunId: run.id,
            taskId: NodeId.make("node:linked-follow-up"),
            generation: 1,
            followUp: { clientRequestId, requestDigest, threadCreatedAt },
          };
          const forged = yield* acceptDelegatedTaskStop({
            ...input,
            followUp: { ...input.followUp, requestDigest: "b".repeat(64) },
          }).pipe(Effect.provideService(McpInvocationContext, scope), Effect.flip);
          assert.deepEqual(forged.details, { delegatedTaskStop: { reason: "missing_send_proof" } });
          assert.equal(
            (yield* acceptDelegatedTaskStop(input).pipe(
              Effect.provideService(McpInvocationContext, scope),
            )).state,
            "accepted",
          );
          const stopped = yield* threads.getThreadProjection(threadId);
          assert.deepEqual(
            stopped.runs.find(({ id }) => id === run.id),
            replacedRun,
          );
          return;
        }
        const stopInput = {
          threadId,
          originalRunId: runs[0]!.id,
          taskId: NodeId.make("node:delegated-receiver"),
          generation: 1,
        };
        const stop = (input: typeof stopInput) =>
          acceptDelegatedTaskStop(input).pipe(Effect.provideService(McpInvocationContext, scope));
        const assertUnconfirmed = Effect.fnUntraced(function* (
          reason: string,
          input: typeof stopInput = stopInput,
        ) {
          const failure = yield* Effect.flip(stop(input));
          // Peers from before the reason read only this message.
          assert.equal(failure.message, "Stop for this task's original run is still unconfirmed.");
          assert.deepEqual(failure.details, { delegatedTaskStop: { reason } });
        });
        yield* assertUnconfirmed("birth_verification_failed", {
          ...stopInput,
          originalRunId: RunId.make("run:other"),
        });
        if (pendingControl) {
          yield* assertUnconfirmed("unsettled_effects");
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const control = (yield* outbox.listByThreadId(threadId)).find(
            (item) => item.request.type === "provider-turn.interrupt-owned",
          )!;
          assert.equal(control.status, "pending");
          if (liveAfterFailure) {
            const request = control.request;
            assert.equal(request.type, "provider-turn.interrupt-owned");
            if (request.type === "provider-turn.interrupt-owned") {
              assert.equal(request.runId, runs[0]!.id);
              assert.equal(request.attemptId, runs[0]!.activeAttemptId);
              assert.equal(request.providerTurnId, "turn:scoped-stop:provider");
              assert.isUndefined(request.backgroundTaskId);
            }
          }
          yield* assertUnconfirmed("unsettled_effects");
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status='running', lease_owner='fixture-control'
              WHERE effect_id=${control.id}`;
          if (state === "control-failed") {
            assert.isTrue(
              yield* outbox.fail({
                effectId: control.id,
                workerId: "fixture-control",
                error: "Provider cannot stop the background task individually.",
              }),
            );
            yield* assertUnconfirmed("lost_stop_effect");
            assert.deepEqual(
              (yield* outbox.listByThreadId(threadId))
                .filter((item) => item.request.type === "provider-turn.interrupt-owned")
                .map(({ status }) => status),
              ["failed"],
            );
            return;
          }
          const settle = () =>
            outbox.succeed({ effectId: control.id, workerId: "fixture-control" });
          assert.isTrue(yield* settle());
          assert.isFalse(yield* settle());
          yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id=${control.id}`;
          if (liveAfterFailure) {
            yield* assertUnconfirmed("live_turn_pending");
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const evidence = yield* projections.getThreadRecords(threadId, [
              "providerTurns",
              "attempts",
            ]);
            const turn = evidence.providerTurns.find(
              ({ id }) => id === "turn:scoped-stop:provider",
            )!;
            const attempt = evidence.attempts.find(({ id }) => id === turn.runAttemptId)!;
            const completedAt = yield* DateTime.now;
            yield* projections.apply({
              id: EventId.make("event:scoped-stop:provider-terminal"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: completedAt,
              payload: { ...turn, status: "interrupted", completedAt },
            });
            yield* assertUnconfirmed("missing_terminal_settlement");
            yield* projections.apply({
              id: EventId.make("event:scoped-stop:provider-settlement"),
              type: "run-attempt.updated",
              threadId,
              occurredAt: completedAt,
              payload: {
                ...attempt,
                providerSettlement: {
                  runAttemptId: attempt.id,
                  providerTurnId: turn.id,
                  status: "interrupted",
                  completedAt,
                },
              },
            });
          }
        }
        const stopped = yield* stop(stopInput);
        assert.deepEqual(stopped, { ...stopInput, state: "accepted" });
        assert.deepEqual(yield* stop(stopInput), stopped);
        assert.equal(
          (yield* threads.getThreadProjection(threadId)).runs[0]?.status,
          liveAfterFailure ? "failed" : pendingControl ? "completed" : "interrupted",
        );
      } else {
        assert.deepEqual(resolved, { state: "closed", projectId });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(launches.launch(prompt))));
        if (state === "shell") {
          const { runs, messages } = yield* threads.getThreadProjection(threadId);
          assert.lengthOf(runs, 0);
          assert.lengthOf(messages, 0);
        } else {
          assert.isFalse(
            (yield* threads.listProjectThreads({ projectId, includeSubagents: true })).some(
              (thread) => thread.id === threadId,
            ),
          );
        }
      }
    }).pipe(Effect.provide(harness.layer));
  },
);

// Stands `projectId` in for a plain folder, not a Git repository, so Git fails
// there with the error a real one raises. It is the Scratch project unless
// `scratch` is false.
function _scratchHarness({ scratch = true }: { readonly scratch?: boolean } = {}) {
  const claimed: Array<ThreadId> = [];
  const scratchRoot = project.workspaceRoot;
  const notARepository = (operation: string, cwd: string) =>
    new GitCommandError({
      operation,
      command: "vcs-route",
      cwd,
      detail: "Failed to resolve the VCS driver for this Git command.",
    });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
      folderForThread: (input) =>
        Effect.sync(() => {
          if (!scratch || input.projectId !== projectId) return Option.none();
          claimed.push(input.threadId);
          return Option.some(`/scratch/folder-${claimed.length}`);
        }),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === scratchRoot ? null : cwd) },
    // The other project is a repository Git cannot read, which must not count as none.
    isGitRepository: (cwd) =>
      cwd === scratchRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.probeWorkTree",
              command: "git rev-parse",
              cwd,
              exitCode: 128,
              detail: "fatal: bad config line 1",
            }),
          ),
    remoteExists: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.remoteExists", input.cwd))
        : Effect.succeed(true),
    createWorktree: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.createWorktree", input.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return {
    ...harness,
    claimed,
    layer: Layer.mergeAll(harness.layer, layerScheduledTasks),
  };
}

const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

const awaitRetryOutcome = (threadId: ThreadId, runId: RunId, afterSequence: number) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* threads
      .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status !== "preparing",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
  });

function _scheduledTaskInput(id: string, targetProjectId: ProjectId) {
  return {
    id: ScheduledTaskId.make(id),
    title: "Daily summary",
    prompt: "Summarize the day.",
    enabled: false,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: targetProjectId,
    threadId: null,
    workspaceStrategy: worktreeStrategy,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };
}

const seedAutoLaunchProject = Effect.fn("Test.seedAutoLaunchProject")(function* (
  sink: EventSink.EventSinkV2["Service"],
) {
  const commandId = CommandId.make("command:launch:auto-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: yield* DateTime.now,
    event: {
      eventId: EventId.make(`${commandId}:event`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: project.createdAt,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        defaultModelSelection: project.defaultModelSelection,
        scripts: [],
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      },
    },
  });
});

const autoLaunchWorkspace = { projectRoot: project.workspaceRoot, worktreePath: null };

it.effect("fences an already-admitted creation when a second connection commits the refusal", () =>
  Effect.gen(function* () {
    const atDispatch = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const input = launchInput({ command: "auto-negative-race", thread: "target" });
    const auto = { ...input, accountRouting: { mode: "auto" } as const };
    const request = autoLaunchRequest(auto)!;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "auto-launch-refusal-" });
    const filename = path.join(dir, "state", "launch.sqlite");
    const secondWriter = EventSink.layer.pipe(
      Layer.provide(
        Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename })),
        ),
      ),
    );
    const harness = makeHarness({
      databaseLayer: SqlitePersistence.layerFromPath(filename).pipe(
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      ),
      dispatch: (command, original) =>
        command.commandId === input.commandId
          ? Deferred.succeed(atDispatch, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(original(command)),
            )
          : original(command),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* seedAutoLaunchProject(sink);
      const pending = yield* launches.launch(input).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(atDispatch);
      const refusal = yield* Effect.gen(function* () {
        const second = yield* EventSink.EventSinkV2;
        return yield* second.commitAutoLaunchRefusal!(
          { request, workspace: autoLaunchWorkspace },
          "Synthetic no allowance",
        );
      }).pipe(Effect.provide(secondWriter));
      assert.equal(refusal?.refusal, "Synthetic no allowance");
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pending)));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(input.commandId)));
      assert.isNull(yield* threads.getThreadShell(input.threadId));
      assert.equal(
        (yield* launches.getDeliveryEvidence(auto, { autoRequest: request })).creation.status,
        "rejected",
      );
      assert.equal((yield* launches.getDeliveryEvidence(input, {})).creation.status, "unknown");
      assert.isEmpty(harness.createWorktree.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "cannot write an Auto refusal over acceptance, another project, or reserved command IDs",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* seedAutoLaunchProject(sink);
      const input = launchInput({ command: "auto-acceptance-first", thread: "target" });
      const accepted = yield* launches.launch(input);
      for (const attempt of [
        input,
        {
          ...input,
          commandId: CommandId.make("auto-nonexistent-project"),
          projectId: otherProjectId,
        },
        { ...input, commandId: CommandId.make("auto-existing-thread") },
        {
          ...input,
          threadId: ThreadId.make("new-auto-thread"),
          commandId: legacyBootstrapCreateCommandId(input.threadId, input.commandId),
        },
        ...[
          "voice-command-native",
          "public:native:v2:create",
          "jones:codex-failover:id:continue",
          "mcp-launch:v1:" + "a".repeat(64),
        ].map((id) => ({
          ...input,
          threadId: ThreadId.make("new-auto-thread"),
          commandId: CommandId.make(id),
        })),
      ]) {
        const request = autoLaunchRequest({ ...attempt, accountRouting: { mode: "auto" } })!;
        const decision = yield* sink.commitAutoLaunchRefusal!(
          { request, workspace: autoLaunchWorkspace },
          "Synthetic no allowance",
        );
        assert.isUndefined(decision);
        assert.isUndefined(yield* sink.readAutoLaunch!(attempt.commandId));
        if (attempt.commandId !== input.commandId)
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(attempt.commandId)));
      }
      const receipt = yield* receipts.getByCommandId(input.commandId);
      assert.isTrue(Option.isSome(receipt) && receipt.value.status === "accepted");
      assert.equal(accepted.threadId, input.threadId);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "retains the exact public Auto refusal when launch planning rejects the first message",
  () => {
    const retiredId = ProviderInstanceId.make("codex-retired-before-planning");
    const harness = makeHarness({
      serverSettings: {
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [retiredId]: { enabled: true } } },
        },
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* seedAutoLaunchProject(sink);
      const { threadId: _threadId, ...input } = launchInput({
        command: "auto-planner-refusal",
        thread: "unused-auto-planner-target",
        message: "Start the first run",
      });
      const original = { ...input, accountRouting: { mode: "auto" } as const };
      const request = autoLaunchRequest(original)!;
      const result = yield* withAccountLaunchBinding(
        launches
          .launch({ ...input, modelSelection: { ...modelSelection, instanceId: retiredId } })
          .pipe(
            Effect.provideService(AutoLaunchIntent, { request, workspace: autoLaunchWorkspace }),
          ),
        input.commandId,
        { instanceId: retiredId, digest: "synthetic-account" },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      const receipt = yield* receipts.getByCommandId(input.commandId);
      assert.isTrue(Option.isSome(receipt) && receipt.value.status === "rejected");
      if (Option.isNone(receipt)) return;
      assert.isNull(yield* threads.getThreadShell(receipt.value.threadId));
      assert.isEmpty(harness.runSetup.mock.calls);

      const evidence = yield* launches.getDeliveryEvidence(original, { autoRequest: request });
      assert.equal(evidence.creation.status, "rejected");
      assert.equal(evidence.initialMessage.status, "rejected");
      const changed = { ...original, title: "Different launch" };
      assert.equal(
        (yield* launches.getDeliveryEvidence(changed, { autoRequest: autoLaunchRequest(changed) }))
          .creation.status,
        "unknown",
      );
      assert.equal((yield* launches.getDeliveryEvidence(input, {})).creation.status, "unknown");

      const resolve = makeAutoLaunchResolver(() => Effect.die("Replay consulted native usage."));
      const replay = yield* resolve(original, launches).pipe(
        Effect.provide(ProjectStore.layer),
        Effect.flip,
      );
      assert.equal(replay.deliveryEvidence?.creation.status, "rejected");
      assert.equal(replay.deliveryEvidence?.initialMessage.status, "rejected");
    }).pipe(Effect.provide(Layer.merge(harness.layer, NodeServices.layer)));
  },
);

it.effect("refuses an initial Auto preparation retry after the registered root retargets", () => {
  let setupAttempts = 0;
  const harness = makeHarness({
    runSetup: (input) =>
      ++setupAttempts === 1
        ? Effect.fail(
            new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
              operation: "openTerminal",
              threadId: input.threadId,
              worktreePath: input.worktreePath,
              cause: "Synthetic setup error",
            }),
          )
        : Effect.succeed({ status: "no-script" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const sink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const physicalRoot = "/checkouts/original-root";
    let currentPhysicalRoot = physicalRoot;
    const workspace = { ...autoLaunchWorkspace, physicalRoot };
    yield* seedAutoLaunchProject(sink);
    yield* Effect.gen(function* () {
      const input = launchInput({
        command: "auto-preparation-retarget",
        thread: "target",
        message: "Start the first run",
      });
      const request = autoLaunchRequest({ ...input, accountRouting: { mode: "auto" } })!;
      const launched = yield* withAccountLaunchBinding(
        launches
          .launch(input)
          .pipe(Effect.provideService(AutoLaunchIntent, { request, workspace })),
        input.commandId,
        { instanceId: modelSelection.instanceId, digest: "synthetic" },
      );
      const failed = yield* preparationSettled(launched.threadId);
      assert.equal(failed.runs[0]?.status, "failed");
      assert.equal(setupAttempts, 1);

      currentPhysicalRoot = "/checkouts/retargeted-root";
      const runId = failed.runs[0]!.id;
      const retryId = CommandId.make("auto-preparation-retarget:retry");
      const afterSequence = yield* threads.getThreadEventSequence(launched.threadId);
      yield* launches.retryPreparation({
        commandId: retryId,
        threadId: launched.threadId,
        runId,
      });
      const settled = yield* awaitRetryOutcome(launched.threadId, runId, afterSequence);
      assert.match(
        settled.commandId ?? "",
        /^auto-preparation-retarget:retry:prepare:[0-9a-f-]+:fail$/,
      );
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "failed",
      );
      assert.equal(setupAttempts, 1);
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: (path) =>
          path === project.workspaceRoot ? Effect.succeed(currentPhysicalRoot) : fs.realPath(path),
      }),
    );
  }).pipe(Effect.provide(Layer.merge(harness.layer, NodeServices.layer)));
});

it.effect.each(["path", "branch", "detached", "before setup", "pruned", "unchanged"])(
  "requires the recorded Auto checkout before retry setup (%s)",
  (changed) => {
    let first = true;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        changed === "before setup" &&
        command.type === "prepared-run.progress" &&
        command.phase === "setup" &&
        command.retryStartedAt !== undefined
          ? dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("replace-at-setup"),
              threadId: command.threadId,
              branch: "replacement",
              worktreePath: "/repo-worktrees/replacement",
            }).pipe(Effect.andThen(dispatch(command)))
          : dispatch(command),
      runSetup: (input) => {
        if (!first) return Effect.succeed({ status: "no-script" as const });
        first = false;
        return Effect.fail(
          new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
            operation: "openTerminal",
            threadId: input.threadId,
            worktreePath: input.worktreePath,
            cause: "Synthetic setup error",
          }),
        );
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* seedAutoLaunchProject(yield* EventSink.EventSinkV2);
      const input = launchInput({
        command: "auto-checkout",
        thread: "auto-checkout-thread",
        message: "Check custody",
        workspace: { type: "worktree", baseRef: "main", branch: "original" },
      });
      const request = autoLaunchRequest({ ...input, accountRouting: { mode: "auto" } })!;
      const { threadId } = yield* withAccountLaunchBinding(
        launches
          .launch(input)
          .pipe(
            Effect.provideService(AutoLaunchIntent, { request, workspace: autoLaunchWorkspace }),
          ),
        input.commandId,
        { instanceId: modelSelection.instanceId, digest: "synthetic-account" },
      );
      const failed = yield* preparationSettled(threadId);
      assert.equal(failed.runs[0]?.status, "failed");
      assert.equal(failed.thread.worktreePath, "/repo-worktrees/feature");
      assert.lengthOf(harness.runSetup.mock.calls, 1);
      if (changed === "pruned")
        yield* pruneEventLogLikeUpstream(yield* threads.getThreadEventSequence(threadId));
      if (changed === "path" || changed === "branch" || changed === "detached")
        yield* threads.dispatch({
          type: "thread.metadata.update",
          threadId,
          commandId: CommandId.make("replace-checkout"),
          branch: changed === "branch" ? "replacement" : "original",
          worktreePath:
            changed === "detached"
              ? null
              : changed === "path"
                ? "/repo-worktrees/replacement"
                : failed.thread.worktreePath,
        });
      const runId = failed.runs[0]!.id;
      const commandId = CommandId.make("retry-checkout");
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      yield* launches.retryPreparation({ threadId, runId, commandId });
      const settled = yield* awaitRetryOutcome(threadId, runId, afterSequence);
      const projection = yield* threads.getThreadProjection(threadId);
      const allowed = changed === "unchanged";
      assert.equal(projection.runs[0]?.status, allowed ? "starting" : "failed");
      if (allowed) {
        assert.match(settled.commandId ?? "", /^retry-checkout:prepare:[0-9a-f-]+:release$/);
      } else if (changed === "before setup") {
        assert.equal(projection.thread.worktreePath, "/repo-worktrees/replacement");
        assert.match(settled.commandId ?? "", /^retry-checkout:prepare:[0-9a-f-]+:fail$/);
      } else {
        assert.equal(settled.commandId, `${commandId}:fail`);
      }
      assert.lengthOf(harness.runSetup.mock.calls, allowed ? 2 : 1);
      assert.lengthOf(harness.createWorktree.mock.calls, 1);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const starts = (yield* outbox.listByThreadId(threadId)).filter(
        (effect) => effect.request.type === "provider-turn.start",
      );
      assert.deepEqual(
        starts.map((effect) => effect.commandId),
        allowed ? [settled.commandId] : [],
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("a delayed retry receipt cannot repeat project-root setup during the next retry", () =>
  Effect.gen(function* () {
    const replayHeld = yield* Deferred.make<void>();
    const deliverReplay = yield* Deferred.make<void>();
    const bStarted = yield* Deferred.make<void>();
    const finishB = yield* Deferred.make<void>();
    const a = CommandId.make("retry-a");
    const b = CommandId.make("retry-b");
    let setups = 0;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        dispatch(command).pipe(
          Effect.tap((result) =>
            command.commandId === a && result.replayed
              ? Deferred.succeed(replayHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(deliverReplay)),
                )
              : Effect.void,
          ),
        ),
      runSetup: (input) => {
        if (++setups <= 2)
          return Effect.fail(
            new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
              operation: "openTerminal",
              threadId: input.threadId,
              worktreePath: input.worktreePath,
              cause: "Initial launch and retry A fail",
            }),
          );
        return (
          setups === 3
            ? Deferred.succeed(bStarted, undefined).pipe(Effect.andThen(Deferred.await(finishB)))
            : Effect.void
        ).pipe(Effect.as({ status: "no-script" as const }));
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "initial", thread: "root", message: "Start in project root" }),
      );
      const failed = yield* preparationSettled(threadId);
      assert.equal(failed.runs[0]?.status, "failed");
      const runId = failed.runs[0]!.id;
      const retry = (commandId: CommandId) =>
        launches.retryPreparation({ commandId, threadId, runId });
      // Join only A's background preparation, including its reservation finalizer.
      // B must remain blocked while every fiber started by the replay finishes.
      const retryA = Effect.gen(function* () {
        const active = new Set<Fiber.Fiber<unknown, unknown>>();
        const receipt = yield* retry(a).pipe(
          Effect.withSupervisor({
            onStart: (fiber) => active.add(fiber),
            onEnd: (fiber) => active.delete(fiber),
            onBlock: () => {},
            onUnblock: () => {},
          }),
        );
        yield* Fiber.awaitAll([...active]);
        assert.isFalse(yield* launches.preparationActive(a));
        return receipt;
      });
      const accepted = yield* retryA;
      assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "failed");
      assert.equal(setups, 2);
      const delayed = yield* retryA.pipe(Effect.forkChild);
      yield* Deferred.await(replayHeld);
      yield* retry(b);
      yield* Deferred.await(bStarted);
      yield* Deferred.succeed(deliverReplay, undefined);
      const replay = yield* Fiber.join(delayed);
      assert.deepEqual(replay.storedEvents, accepted.storedEvents);
      assert.isNotEmpty(replay.storedEvents);
      assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "preparing");
      assert.equal(setups, 3);
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      yield* Deferred.succeed(finishB, undefined);
      const released = yield* awaitRetryOutcome(threadId, runId, afterSequence);
      assert.match(released.commandId ?? "", /^retry-b:prepare:[0-9a-f-]+:release$/);
      assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "starting");
      assert.deepEqual(
        harness.runSetup.mock.calls.map(([input]) => input.worktreePath),
        ["/repo", "/repo", "/repo"],
      );
      const starts = (yield* outbox.listByThreadId(threadId)).filter(
        (effect) => effect.request.type === "provider-turn.start",
      );
      assert.deepEqual(
        starts.map((effect) => effect.commandId),
        [released.commandId],
      );
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          Deferred.succeed(deliverReplay, undefined),
          Deferred.succeed(finishB, undefined),
        ),
      ),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect(
  "fences the stopped worker after a retry commits on the production preparation layer",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stale = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const staleDone = yield* Deferred.make<boolean>();
      const retryEntered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let setups = 0;
      const harness = makeHarness({
        runSetup: () =>
          ++setups === 1
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Deferred.succeed(retryEntered, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({ status: "no-script" as const }),
              ),
        dispatch: (command, dispatch) =>
          command.type === "prepared-run.fail" && command.commandId === "first:fail"
            ? Deferred.succeed(stale, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(dispatch(command)),
                Effect.onExit((exit) => Deferred.succeed(staleDone, Exit.isFailure(exit))),
              )
            : dispatch(command),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { threadId } = yield* launches.launch(
          launchInput({
            command: "first",
            thread: "race",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "first-branch" },
          }),
        );
        yield* Deferred.await(entered);
        const runId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId,
        });
        yield* Deferred.await(stale);
        yield* launches.retryPreparation({ threadId, runId, commandId: CommandId.make("second") });
        yield* Deferred.await(retryEntered);
        yield* Deferred.succeed(resume, undefined);
        assert.isTrue(yield* Deferred.await(staleDone), "old failure should be rejected");
        const late = yield* threads
          .dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("first:release"),
            threadId,
            runId,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(late));
        assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "preparing");
        const afterSequence = yield* threads.getThreadEventSequence(threadId);
        yield* Deferred.succeed(finish, undefined);
        const released = yield* awaitRetryOutcome(threadId, runId, afterSequence);
        assert.match(released.commandId ?? "", /^second:prepare:[0-9a-f-]+:release$/);
        assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "starting");
        const starts = (yield* outbox.listByThreadId(threadId)).filter(
          (e) => e.request.type === "provider-turn.start",
        );
        assert.deepEqual(
          starts.map((e) => e.commandId),
          [released.commandId],
        );
      }).pipe(
        Effect.ensuring(
          Effect.andThen(Deferred.succeed(resume, undefined), Deferred.succeed(finish, undefined)),
        ),
        Effect.provide(harness.layer),
      );
    }),
);

it.effect("prepares a new Auto worktree and replays its original admission", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const sink = yield* EventSink.EventSinkV2;
    yield* seedAutoLaunchProject(sink);
    const input = launchInput({
      command: "auto-new-worktree",
      thread: "auto-new-worktree-target",
      message: "Start in a new checkout",
      workspace: { type: "worktree", baseRef: "main", branch: "synthetic-branch" },
    });
    const request = autoLaunchRequest({ ...input, accountRouting: { mode: "auto" } })!;
    const created = yield* withAccountLaunchBinding(
      launches.launch(input).pipe(
        Effect.provideService(AutoLaunchIntent, {
          request,
          workspace: autoLaunchWorkspace,
        }),
      ),
      input.commandId,
      { instanceId: modelSelection.instanceId, digest: "synthetic-account" },
    );
    const settled = yield* preparationSettled(created.threadId);
    assert.equal(settled.runs[0]?.status, "starting");
    assert.equal(settled.thread.worktreePath, "/repo-worktrees/feature");
    assert.equal(settled.thread.branch, "synthetic-branch");
    assert.lengthOf(harness.createWorktree.mock.calls, 1);
    const replay = yield* launches
      .launch(input)
      .pipe(Effect.provideService(AutoLaunchIntent, { request }));
    assert.isTrue(replay.resumed);
    assert.equal(replay.threadId, created.threadId);
    assert.lengthOf(harness.createWorktree.mock.calls, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([false, true])(
  "replays only the original Auto launch, with first message %s",
  (withPrompt) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* seedAutoLaunchProject(sink);
      const input = launchInput({
        command: "auto-workspace-identity",
        thread: "target",
        ...(withPrompt ? { message: "Original first prompt" } : {}),
      });
      const original = { ...input, accountRouting: { mode: "auto" } as const };
      const request = autoLaunchRequest(original)!;
      const created = yield* withAccountLaunchBinding(
        launches
          .launch(input)
          .pipe(
            Effect.provideService(AutoLaunchIntent, { request, workspace: autoLaunchWorkspace }),
          ),
        input.commandId,
        { instanceId: modelSelection.instanceId, digest: "synthetic-account" },
      );
      const repeated = yield* launches
        .launch(input)
        .pipe(Effect.provideService(AutoLaunchIntent, { request }));
      assert.isTrue(repeated.resumed);
      assert.equal(repeated.threadId, created.threadId);
      assert.deepEqual(
        repeated.projection.runs.map((run) => run.id),
        created.projection.runs.map((run) => run.id),
      );
      assert.equal(
        (yield* launches.getDeliveryEvidence(original, { autoRequest: request })).creation.status,
        "accepted",
      );
      const rawReplay = yield* threads
        .dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: "Changed raw create",
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: "/repo-worktrees/different",
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(rawReplay));
      const changedMessage = {
        messageId: input.initialMessage?.messageId ?? MessageId.make("new-first-message"),
        text: "Different first prompt",
        attachments: [],
      };
      const worktree = { type: "worktree", baseRef: "main" } as const;
      for (const changed of [
        input,
        { ...input, workspaceStrategy: worktree, initialMessage: changedMessage },
        { ...original, workspaceStrategy: worktree, initialMessage: changedMessage },
        { ...original, projectId: otherProjectId },
        { ...original, threadId: ThreadId.make("different-auto-target") },
        { ...original, initialMessage: changedMessage },
      ]) {
        const candidate = "accountRouting" in changed ? autoLaunchRequest(changed) : undefined;
        const outcome = yield* launches
          .launch(changed)
          .pipe(
            Effect.provideService(
              AutoLaunchIntent,
              candidate === undefined ? undefined : { request: candidate },
            ),
            Effect.exit,
          );
        assert.isTrue(Exit.isFailure(outcome));
        assert.equal(
          (yield* launches.getDeliveryEvidence(changed, { autoRequest: candidate })).creation
            .status,
          "unknown",
        );
      }
      const final = yield* launches
        .launch(input)
        .pipe(Effect.provideService(AutoLaunchIntent, { request }));
      assert.isNull(final.projection.thread.worktreePath);
      assert.equal(final.projection.messages.length, withPrompt ? 1 : 0);
      assert.isEmpty(harness.createWorktree.mock.calls);
      if (input.initialMessage !== undefined) {
        yield* preparationSettled(created.threadId);
        const sql = yield* SqlClient.SqlClient;
        const messageId = input.initialMessage.messageId;
        const accepted = (yield* sink.readAutoLaunch!(input.commandId))?.acceptance;
        assert.equal(accepted?.firstMessage?.messageId, messageId);
        yield* sql`DELETE FROM orchestration_events WHERE command_id = ${input.commandId}
          AND event_type IN ('run.created', 'message.updated')`;
        const observation = yield* makeCommandObservationQuery().pipe(
          Effect.provide(ProjectionStore.layer),
        );
        const observed = yield* observation.observe({
          threadId: created.threadId,
          commandId: input.commandId,
          messageId,
        });
        assert.equal(observed.commandStatus, "accepted");
        assert.oneOf(observed.correlation, ["pending", "exact"]);
        assert.equal(observed.acceptedSequence, accepted?.sequence);
        const unrelated = yield* observation.observe({
          threadId: created.threadId,
          commandId: input.commandId,
          messageId: MessageId.make("unrelated-message"),
        });
        assert.equal(unrelated.correlation, "missing");
        const recovered = yield* launches
          .launch(input)
          .pipe(Effect.provideService(AutoLaunchIntent, { request }));
        assert.isTrue(recovered.resumed);
        assert.equal(recovered.sequence, accepted?.sequence);
        assert.lengthOf(recovered.projection.runs, 1);
        assert.equal(
          (yield* launches.getDeliveryEvidence(original, { autoRequest: request })).initialMessage
            .status,
          "accepted",
        );
      }
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("imports a native ACP session again after its T3 thread is deleted", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
          getCatalogSource: () => instance,
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () => Effect.succeed(1),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = { projectId, instanceId, sessionId: "native-session-kept-after-delete" };
    const first = yield* sessions.importSession(input);
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-imported-session"),
      threadId: first.threadId,
    });
    assert.isNull(yield* threads.getThreadShell(first.threadId));
    assert.isNull(yield* sessions.findOwner({ driver, instanceId, sessionId: input.sessionId }));

    const second = yield* sessions.importSession(input).pipe(
      Effect.match({
        onFailure: (error) => error.message,
        onSuccess: (result) => result.imported,
      }),
    );
    assert.strictEqual(second, true);
  }).pipe(Effect.provide(importLayer));
});

it.effect("does not report a native ACP session as imported when its history read fails", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
          getCatalogSource: () => instance,
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () =>
            Effect.fail(new Cause.TimeoutError("History temporarily unavailable")),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const reported = yield* sessions
      .importSession({ projectId, instanceId, sessionId: "native-session-unreadable-history" })
      .pipe(
        Effect.match({
          onFailure: () => "failed",
          onSuccess: (result) => (result.imported ? "imported" : "not imported"),
        }),
      );
    assert.notStrictEqual(reported, "imported");
  }).pipe(Effect.provide(importLayer));
});

// A project whose approved layout command leaves a line in `ran` each time it runs.
const _withLayoutProject = <A, E>(
  test: (context: {
    readonly ran: Effect.Effect<string>;
    readonly harness: ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
  options: Omit<HarnessOptions, "taskFolders"> = {},
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-layout-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    const ran = path.join(tmp, "ran");
    yield* fileSystem.makeDirectory(shop);
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "launch@example.test"],
      ["config", "user.name", "Launch"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd: shop, args });
    }
    yield* fileSystem.writeFileString(
      path.join(shop, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
        },
      }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const harness = makeHarness({
        ...options,
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fileSystem.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
        harness,
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerGit)), Effect.scoped);
};

const taskFolderLaunchCases = [
  { kind: "side chat", name: "retains the recorded task folder when setup is cancelled" },
  { kind: "idle", name: "refuses idle task folder creation without per-checkout custody" },
  { kind: "independent launch", name: "retains a task folder shared with an independent launch" },
  { kind: "unpublished", name: "cleans real task folder checkouts interrupted before publication" },
] as const;

it.live.each(taskFolderLaunchCases)("$name", ({ kind }) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-folders-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "launch-test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    // A project folder that is not a repository, holding two that are.
    const shop = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
    );
    const repositories = [path.join(shop, "api"), path.join(shop, "web")];
    for (const folder of repositories) {
      yield* fileSystem.makeDirectory(folder);
      yield* run(folder, "init", "-b", "main");
      yield* run(folder, "config", "user.email", "launch@example.test");
      yield* run(folder, "config", "user.name", "Launch");
      yield* fileSystem.writeFileString(path.join(folder, "README.md"), "start\n");
      yield* run(folder, "add", ".");
      yield* run(folder, "commit", "-m", "initial");
    }
    state.workspaceRoot = shop;
    state.trackedFolders = repositories.map((folder) => ({
      path: folder,
      name: path.basename(folder),
    }));
    const initialRegistrations = yield* Effect.forEach(repositories, (folder) =>
      run(folder, "worktree", "list", "--porcelain"),
    );
    const entered = yield* Deferred.make<void>();
    const claimedRoot = yield* Deferred.make<string>();
    const checkoutsCreated = yield* Deferred.make<void>();
    const interruptCreate = yield* Deferred.make<void>();
    const taskFolderLayer =
      kind === "unpublished"
        ? Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (folders) =>
              TaskFolders.TaskFolders.of({
                ...folders,
                create: (input) =>
                  folders.create({
                    ...input,
                    onClaimed: (folder, branch) =>
                      (input.onClaimed?.(folder, branch) ?? Effect.void).pipe(
                        Effect.andThen(Deferred.succeed(claimedRoot, folder.root)),
                        Effect.asVoid,
                      ),
                    onRepository: (progress) =>
                      (input.onRepository?.(progress) ?? Effect.void).pipe(
                        Effect.andThen(
                          progress.done === progress.total
                            ? Deferred.succeed(checkoutsCreated, undefined).pipe(
                                Effect.andThen(Deferred.await(interruptCreate)),
                                Effect.andThen(Effect.interrupt),
                              )
                            : Effect.void,
                        ),
                      ),
                  }),
              }),
            ),
          ).pipe(Layer.provide(layerTaskFolders))
        : layerTaskFolders;
    const parentId = ThreadId.make("thread:task-folder");
    const harness = makeHarness({
      taskFolders: taskFolderLayer,
      runSetup: ({ threadId }) =>
        threadId === parentId
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ status: "no-script" }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:task-folder",
        thread: parentId,
        ...(kind === "idle" ? {} : { message: "Start" }),
        workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
      });
      const releaseCommandId = CommandId.make(`${input.commandId}:release`);
      const assertSourcesUnchanged = Effect.gen(function* () {
        for (const [index, folder] of repositories.entries()) {
          assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
          assert.equal(
            yield* run(folder, "worktree", "list", "--porcelain"),
            initialRegistrations[index],
          );
        }
      });
      if (kind === "idle") {
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const refused = yield* launches.launch(input).pipe(Effect.flip);
        assert.instanceOf(refused, ThreadLaunch.ThreadLaunchError);
        assert.equal(refused.operation, "provision-worktree");
        assert.equal(
          refused.cause,
          "This launch path does not have a preparation receipt and base policy for every task folder checkout.",
        );
        assert.isNull(yield* threads.getThreadShell(parentId));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(input.commandId)));
        assert.isNull(yield* tracker.get(parentId));
        assert.isEmpty(harness.runSetup.mock.calls);
        assert.isEmpty(yield* outbox.listByCommandId(releaseCommandId));
        yield* assertSourcesUnchanged;
        return;
      }

      const launched = yield* launches.launch(input);
      if (kind === "unpublished") {
        const root = yield* Deferred.await(claimedRoot);
        yield* Deferred.await(checkoutsCreated);
        const taskFolder = yield* taskFolders.find(root);
        assert.isNotNull(taskFolder);
        assert.lengthOf(taskFolder.repositories, repositories.length);
        for (const repository of taskFolder.repositories) {
          assert.include(
            yield* run(repository.repositoryPath, "worktree", "list", "--porcelain"),
            `worktree ${repository.worktreePath}\n`,
          );
          assert.equal(
            yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
            "feature/launch",
          );
        }
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);

        yield* Deferred.succeed(interruptCreate, undefined);
        const after = yield* preparationSettled(launched.threadId);
        const failedRun = after.runs[0]!;
        assert.equal(failedRun.status, "failed");
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const receipt = yield* receipts.getByCommandId(
          CommandId.make(`${failedRun.id}:task-folder:worktree`),
        );
        assert.equal(Option.getOrUndefined(receipt)?.status, "accepted");
        const failure = after.turnItems.find((item) => item.type === "error");
        assert.equal(
          failure?.failure.code,
          ORCHESTRATION_V2_WORKSPACE_PREPARATION_RECONCILIATION_CODE,
        );
        assert.include(failure?.failure.message ?? "", "needs reconciliation");
        const retryId = CommandId.make(`${input.commandId}:retry`);
        const refused = yield* launches
          .retryPreparation({
            commandId: retryId,
            threadId: launched.threadId,
            runId: failedRun.id,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorDispatchError");
        assert.include(String(refused.cause), "needs reconciliation");
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
          "failed",
        );
        assert.isNull(after.thread.worktreePath);
        assert.isNull(yield* taskFolders.find(root));
        assert.isFalse(yield* fileSystem.exists(root));
        assert.isEmpty(harness.runSetup.mock.calls);
        assert.isEmpty(yield* outbox.listByCommandId(releaseCommandId));
        yield* assertSourcesUnchanged;
        return;
      }

      yield* Deferred.await(entered);
      const { thread, runs } = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(runs[0]?.status, "preparing");
      assert.equal(runs[0]?.workspacePreparation?.type, "worktree");
      const taskFolder = yield* taskFolders.find(thread.worktreePath!);
      assert.isNotNull(taskFolder);
      assert.equal(taskFolder.projectId, input.projectId);
      assert.equal(thread.worktreePath, taskFolder.projectPath);
      assert.equal(thread.branch, "feature/launch");
      assert.sameMembers(
        taskFolder.repositories.map((repository) => repository.repositoryPath),
        repositories,
      );
      const registrations = yield* Effect.forEach(repositories, (folder) =>
        run(folder, "worktree", "list", "--porcelain"),
      );
      for (const repository of taskFolder.repositories) {
        assert.equal(
          yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature/launch",
        );
      }
      const stages = (yield* tracker.get(launched.threadId))!.stages;
      assert.deepEqual(
        stages.map((stage) => [stage.id, stage.status]),
        [
          ["fetch", "skipped"],
          ["checkout", "done"],
          ["submodules", "skipped"],
          ["setup-script", "running"],
          ["agent", "pending"],
        ],
      );
      assert.match(stages[1]?.detail ?? "", /\(2 of 2\)$/);

      if (kind === "independent launch") {
        const checkoutPath = taskFolder.repositories[0]!.worktreePath;
        const sentinel = path.join(checkoutPath, "sentinel.txt");
        const shared = yield* launches.launch(
          launchInput({
            command: "launch:existing-checkout",
            thread: "thread:existing-checkout",
            workspace: { type: "existing_worktree", worktreePath: checkoutPath },
          }),
        );
        assert.equal(shared.projection.thread.worktreePath, checkoutPath);
        yield* fileSystem.writeFileString(sentinel, "edit");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(yield* fileSystem.readFileString(sentinel), "edit");
        assert.equal(
          (yield* threads.getThreadProjection(shared.threadId)).thread.worktreePath,
          checkoutPath,
        );
        const sideChatId = yield* forkSideChat(threads, launched.threadId, "after-cancellation");
        assert.equal(
          (yield* threads.getThreadProjection(sideChatId)).thread.worktreePath,
          taskFolder.projectPath,
        );
      } else {
        const refused = yield* forkSideChat(threads, launched.threadId, "during-setup").pipe(
          Effect.flip,
        );
        assert.equal(refused._tag, "OrchestratorDispatchError");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
      }

      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(after.runs[0]?.status, "failed");
      assert.equal(after.thread.worktreePath, thread.worktreePath);
      assert.equal(after.thread.branch, thread.branch);
      assert.deepEqual(yield* taskFolders.find(taskFolder.root), taskFolder);
      assert.isTrue(yield* fileSystem.exists(taskFolder.root));
      assert.isEmpty(yield* outbox.listByCommandId(releaseCommandId));
      for (const [index, folder] of repositories.entries()) {
        assert.equal(yield* run(folder, "worktree", "list", "--porcelain"), registrations[index]);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit), Effect.scoped);
});

it.effect("stops an in-flight branch rename when tracked setup is cancelled", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const branchNameInterrupted = yield* Deferred.make<void>();
    const renameAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renameAttempted, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () => Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
          Effect.onInterrupt(() => Deferred.succeed(branchNameInterrupted, undefined)),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-renaming",
          thread: "thread:cancel-renaming",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* Deferred.await(branchNameStarted);
      const before = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(before.thread.worktreePath, "/repo-worktrees/feature");
      assert.equal(before.thread.branch, harness.createWorktree.mock.calls[0]?.[0].newRefName);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      yield* Deferred.succeed(allowBranchName, undefined);
      yield* Effect.raceFirst(
        Deferred.await(branchNameInterrupted),
        Deferred.await(renameAttempted),
      );
      assert.isTrue(
        yield* Deferred.isDone(branchNameInterrupted),
        "the cancelled setup's branch rename kept running",
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(after.thread.worktreePath, before.thread.worktreePath);
      assert.equal(after.thread.branch, before.thread.branch);
      assert.equal(after.runs[0]?.status, "failed");
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isEmpty(harness.deleteLocalBranch.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shows an async setup as done while the agent still waits for its branch name", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          writeCompletion: Effect.void,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
        }),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:async-setup-before-name",
          thread: "thread:async-setup-before-name",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      const snapshot = yield* tracker.stream({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (current) =>
            current?.stages.some(
              (stage) =>
                (stage.id === "setup-script" &&
                  (stage.status === "done" || stage.status === "failed")) ||
                (stage.id === "agent" && stage.status === "done"),
            ) === true,
        ),
        Stream.runHead,
      );
      const stages = Option.getOrUndefined(snapshot)?.stages ?? [];
      const setupStage = stages.find((stage) => stage.id === "setup-script");
      assert.equal(setupStage?.status, "done");
      assert.isNotNull(setupStage?.endedAt ?? null);
      assert.notEqual(stages.find((stage) => stage.id === "agent")?.status, "done");
      yield* Deferred.succeed(allowBranchName, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-retry-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const created = yield* launches.launch(
      launchInput({
        command: "command:send:retry-setup",
        thread: "thread:send:retry-after-disable",
      }),
    );

    const sendInput = {
      commandId: CommandId.make("command:send:retry-after-disable"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:send:retry-after-disable"),
      text: "Hello again",
      attachments: [],
      mode: "auto" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const first = yield* threads.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* threads.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* threads
      .sendToThread({
        ...sendInput,
        commandId: CommandId.make("command:send:fresh-after-disable"),
        messageId: MessageId.make("message:send:fresh-after-disable"),
      })
      .pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect(
  "legacy preparation keeps original C absent until the persisted release and replays that receipt",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const continueSetup = yield* Deferred.make<void>();
      const harness = makeHarness({
        runSetup: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(continueSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const layerOutbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectCommandId = CommandId.make("legacy:original-C:project-fixture");
        yield* sink.commitProjectCommand({
          commandId: projectCommandId,
          projectId,
          commandType: "project.create",
          acceptedAt: yield* DateTime.now,
          event: {
            eventId: EventId.make(`${projectCommandId}:event`),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: project.createdAt,
            commandId: projectCommandId,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: [],
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          },
        });
        const base = launchInput({
          command: "legacy:original-C",
          thread: "legacy:thread",
          message: "Legacy prompt",
        });
        const createCommandId = legacyBootstrapCreateCommandId(base.threadId, base.commandId);
        const policy = {
          version: 1 as const,
          createCommandId,
          birthCommandId: CommandId.make(`${createCommandId}:initial-message`),
          releaseCommandId: base.commandId,
          projectId,
          threadId: base.threadId,
          messageId: base.initialMessage!.messageId,
          payloadHash: "fixture-hash",
          ownsNewThread: true,
        };
        const input = {
          ...base,
          commandId: createCommandId,
          preparationReleaseCommandId: base.commandId,
          legacyBootstrap: policy,
        };
        const request = yield* launches.launch(input).pipe(Effect.forkChild);
        yield* Effect.race(
          Deferred.await(entered),
          Fiber.join(request).pipe(
            Effect.andThen(Effect.die("Legacy launch completed before its held setup milestone.")),
          ),
        );
        const preparing = yield* threads.getLegacyBootstrapRecords(base.threadId);
        assert.equal(preparing.runs[0]?.status, "preparing");
        assert.deepEqual(preparing.thread.legacyBootstrapClaim, policy);
        assert.deepEqual(preparing.runs[0]?.legacyBootstrap, {
          ...policy,
          runId: preparing.runs[0]!.id,
        });
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(base.commandId)));
        assert.isEmpty(yield* layerOutbox.listByCommandId(base.commandId));
        yield* Deferred.succeed(continueSetup, undefined);
        const launched = yield* Fiber.join(request);
        assert.equal(launched.projection.runs[0]?.status, "starting");
        assert.equal(
          launched.legacyReleaseSequence,
          (yield* receipts.getByCommandId(base.commandId)).pipe(
            Option.map((receipt) => receipt.resultSequence),
            Option.getOrThrow,
          ),
        );
        const effects = yield* layerOutbox.listByCommandId(base.commandId);
        assert.lengthOf(
          effects.filter(({ request }) => request.type === "provider-turn.start"),
          1,
        );
        const replayed = yield* launches.launch(input);
        assert.isTrue(replayed.resumed);
        assert.equal(replayed.projection.runs[0]?.status, "starting");
        const release = yield* threads.dispatch({
          type: "prepared-run.release",
          commandId: base.commandId,
          threadId: base.threadId,
          runId: launched.projection.runs[0]!.id,
          legacyBootstrap: { ...policy, runId: launched.projection.runs[0]!.id },
        });
        assert.isTrue(
          release.storedEvents.some(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.legacyBootstrap?.releaseCommandId === base.commandId,
          ),
        );
        assert.isEmpty(
          yield* layerOutbox.listByCommandId(CommandId.make(`${createCommandId}:release`)),
        );
        const changed = yield* launches
          .launch({ ...input, legacyBootstrap: { ...policy, payloadHash: "changed" } })
          .pipe(Effect.flip);
        assert.equal(changed._tag, "ThreadLaunchError");
        assert.lengthOf((yield* threads.getThreadProjection(base.threadId)).runs, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  "message",
  "empty",
  "reuse-empty-with-message",
  "eager",
  "project-eager",
  "project-on-write",
  "capability-unavailable",
  "explicit",
  "unsupported",
] as const)("conversation launch %s selects allocation without idle preparation", (kind) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "c9-launch-seam-" });
    let allocated = 0;
    let fallback = 0;
    const bindings = new Map<string, ConversationPolicy.Binding>();
    const conversationLayer = Layer.mock(ConversationPolicy.ConversationPolicy)({
      ownsPath: (path) => path === cwd,
      preflight: () => Effect.void,
      allocate: (input) =>
        Effect.sync(() => {
          allocated++;
          const binding = { ...conversationFixtureBinding(input), path: cwd };
          bindings.set(input.threadId, binding);
          return binding;
        }),
      lookup: (threadId) => Effect.succeed(bindings.get(threadId) ?? null),
      fallback: () =>
        Effect.sync(() => {
          fallback++;
        }),
    });
    const projectSettings: HarnessOptions["serverSettings"] =
      kind === "project-eager" || kind === "project-on-write"
        ? {
            worktreeAllocation: "eager",
            projectSettingsOverrides: {
              [projectId]: {
                worktreeAllocation: kind === "project-eager" ? "eager" : "on-write",
              },
            },
          }
        : undefined;
    const harness = makeHarness({
      ...(kind === "capability-unavailable" ? {} : { conversationLayer }),
      ...(projectSettings === undefined ? {} : { serverSettings: projectSettings }),
      ...(kind === "eager" ? { serverSettings: { worktreeAllocation: "eager" } } : {}),
      ...(kind === "unsupported" ? { conversationDriver: "cursor" } : {}),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: `command:c9:${kind}`,
        thread: `thread:c9:${kind}`,
        workspace: kind === "explicit" ? { type: "root" } : { type: "auto", baseRef: "main" },
        ...(kind === "empty" ? {} : { message: "Inspect the source." }),
      });
      if (kind === "reuse-empty-with-message") {
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:c9:empty-shell"),
          threadId: input.threadId,
          projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: "main",
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
      }
      const result = yield* launches.launch({
        ...input,
        ...(kind === "reuse-empty-with-message" ? { reuseExistingThread: true } : {}),
      });
      if (kind !== "empty") yield* preparationSettled(result.threadId);
      const isConversation =
        kind === "empty" ||
        kind === "message" ||
        kind === "reuse-empty-with-message" ||
        kind === "project-on-write";
      assert.equal(allocated, isConversation ? 1 : 0);
      assert.equal(fallback, 0);
      assert.equal(
        harness.createWorktree.mock.calls.length,
        kind === "eager" ||
          kind === "project-eager" ||
          kind === "capability-unavailable" ||
          kind === "unsupported"
          ? 1
          : 0,
      );
      if (isConversation) {
        assert.equal(bindings.get(result.threadId)?.path, cwd);
        assert.equal(harness.runSetup.mock.calls.length, 0);
        const sql = yield* SqlClient.SqlClient;
        assert.lengthOf(
          yield* sql`SELECT 1 FROM jones_idle_worktree_admission WHERE thread_id=${result.threadId}`,
          0,
        );
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false] as const)(
  "auto eager worktree fallback respects newWorktreesStartFromOrigin=%s",
  (newWorktreesStartFromOrigin) =>
    Effect.gen(function* () {
      const fetched: Array<string> = [];
      const harness = makeHarness({
        conversationDriver: "cursor",
        serverSettings: { newWorktreesStartFromOrigin },
        hasCommit: () => Effect.succeed(true),
        fetchWorktreeBaseCommit: ({ refName }) =>
          Effect.sync(() => {
            fetched.push(refName);
            return {
              remoteName: "origin",
              remoteRefName: `origin/${refName}`,
              commitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            };
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const input = launchInput({
          command: `command:auto-origin:${String(newWorktreesStartFromOrigin)}`,
          thread: `thread:auto-origin:${String(newWorktreesStartFromOrigin)}`,
          workspace: { type: "auto", baseRef: "main" },
          message: "Inspect the source.",
        });
        const result = yield* launches.launch(input);
        yield* preparationSettled(result.threadId);
        assert.deepEqual(fetched, newWorktreesStartFromOrigin ? ["main"] : []);
        assert.equal(harness.createWorktree.mock.calls.length, 1);
        const createInput = harness.createWorktree.mock.calls[0]?.[0];
        assert.equal(
          createInput?.refName,
          newWorktreesStartFromOrigin ? "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" : "main",
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["idle", "message"] as const)(
  "On write %s refuses deterministic placement before the thread claim and can retry",
  (kind) =>
    Effect.gen(function* () {
      let refuse = true;
      const conversationLayer = Layer.mock(ConversationPolicy.ConversationPolicy)({
        lookup: () => Effect.succeed(null),
        ownsPath: () => false,
        preflight: (input) =>
          refuse
            ? Effect.fail(
                new ConversationPolicy.ConversationWorkspaceError({
                  threadId: input.threadId,
                  reason: "placement",
                  placementRule: "system_temp",
                }),
              )
            : Effect.void,
        allocate: (input) => Effect.succeed(conversationFixtureBinding(input)),
      });
      const harness = makeHarness({ conversationLayer });
      yield* Effect.gen(function* () {
        const launch = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const input = launchInput({
          command: `command:on-write-preflight:${kind}`,
          thread: `thread:on-write-preflight:${kind}`,
          workspace: { type: "auto" },
          ...(kind === "message" ? { message: "Read the project." } : {}),
        });
        const failure = yield* launch.launch(input).pipe(Effect.flip);
        assert.equal(failure._tag, "ThreadLaunchError");
        if (failure._tag !== "ThreadLaunchError") return;
        assert.isUndefined(failure.threadId);
        assert.deepEqual(failure.conversationFailure, {
          stage: "preflight",
          detail: "Conversation state lies inside the system temporary directory.",
        });
        assert.isNull(yield* threads.getThreadShell(input.threadId));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(input.commandId)));

        refuse = false;
        const result = yield* launch.launch(input);
        assert.equal(result.threadId, input.threadId);
        assert.lengthOf(result.projection.runs, kind === "message" ? 1 : 0);
        assert.equal(harness.createWorktree.mock.calls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
);

function conversationFixtureBinding(
  input: ConversationPolicy.ConversationAllocationInput,
): ConversationPolicy.Binding {
  return {
    threadId: input.threadId,
    projectId: input.projectId,
    ownerThreadId: input.threadId,
    path: "/conversation-fixture",
    device: "fixture",
    inode: "fixture",
    state: "conversation",
    commonDirectory: "/objects",
    commit: "a".repeat(40),
    baseRef: "main",
  };
}

it.effect.each(["new-idle", "new-message", "reuse-draft", "replay-idle"] as const)(
  "On write %s handles an allocation failure after a thread claim",
  (kind) =>
    Effect.gen(function* () {
      let allocationCount = 0;
      let binding: ConversationPolicy.Binding | null = null;
      let preflightCount = 0;
      const conversationLayer = Layer.mock(ConversationPolicy.ConversationPolicy)({
        lookup: () => Effect.sync(() => binding),
        ownsPath: () => false,
        preflight: () =>
          Effect.sync(() => {
            preflightCount++;
          }),
        allocate: (input, onUnboundFailure) =>
          Effect.gen(function* () {
            allocationCount++;
            if (allocationCount === 1 && kind !== "replay-idle") {
              if (onUnboundFailure !== undefined) yield* onUnboundFailure;
              return yield* new ConversationPolicy.ConversationWorkspaceError({
                threadId: input.threadId,
                reason: "storage",
              });
            }
            binding = conversationFixtureBinding(input);
            return binding;
          }),
      });
      const harness = makeHarness({ conversationLayer });
      yield* Effect.gen(function* () {
        const launch = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const events = yield* EventSink.EventSinkV2;
        const input = {
          ...launchInput({
            command: `command:on-write-allocation:${kind}`,
            thread: `thread:on-write-allocation:${kind}`,
            workspace: { type: "auto" },
            ...(kind === "new-message" ? { message: "Read the project." } : {}),
          }),
          ...(kind === "reuse-draft" ? { reuseExistingThread: true } : {}),
        };
        // Represent a composer draft or a claim left by an older server.
        if (kind === "reuse-draft" || kind === "replay-idle") {
          yield* threads.dispatch({
            type: "thread.create",
            commandId:
              kind === "replay-idle" ? input.commandId : CommandId.make(`${input.commandId}:draft`),
            threadId: input.threadId,
            projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: null,
            worktreePath: null,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          });
        }
        if (kind !== "replay-idle") {
          const failure = yield* launch.launch(input).pipe(Effect.flip);
          assert.equal(failure._tag, "ThreadLaunchError");
          if (failure._tag !== "ThreadLaunchError") return;
          assert.equal(failure.threadId, input.threadId);
          assert.deepEqual(failure.conversationFailure, {
            stage: "allocation",
            detail: "Conversation workspace: storage.",
            cleanup: kind === "reuse-draft" ? "preserved" : "deleted",
          });
        }
        const shouldDelete = kind === "new-idle" || kind === "new-message";
        const shell = yield* threads.getThreadShell(input.threadId);
        if (shouldDelete) assert.isNull(shell);
        else assert.isNotNull(shell);
        const tombstone = yield* events
          .readByCommandId({
            commandId: CommandId.make(`${input.commandId}:on-write-allocation-failed`),
          })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          tombstone.map(({ event }) => event.type),
          shouldDelete ? ["thread.deleted"] : [],
        );
        const claim = yield* events
          .readByCommandId({ commandId: input.commandId })
          .pipe(Stream.runCollect);
        assert.isFalse(
          claim.some(
            ({ event }) => event.type === "run.created" || event.type === "message.updated",
          ),
        );
        const newMessage = yield* events
          .readByCommandId({ commandId: CommandId.make(`${input.commandId}:initial-message`) })
          .pipe(Stream.runCollect);
        assert.lengthOf(newMessage, 0);
        if (!shouldDelete) {
          const projection = yield* threads.getThreadRecords(input.threadId, ["runs"]);
          assert.lengthOf(projection.runs, 0);
        }
        if (shouldDelete) {
          yield* launch.launch(input).pipe(Effect.flip);
          assert.equal(allocationCount, 1);
        } else {
          const bound = yield* launch.launch(input);
          assert.equal(bound.threadId, input.threadId);
          assert.isNotNull(binding);
          const repeated = yield* launch.launch(input);
          assert.equal(repeated.threadId, input.threadId);
          assert.equal(allocationCount, kind === "replay-idle" ? 1 : 2);
        }
        assert.equal(preflightCount, kind === "replay-idle" ? 0 : 1);
        assert.equal(harness.createWorktree.mock.calls.length, 0);
        assert.equal(harness.runSetup.mock.calls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
);
