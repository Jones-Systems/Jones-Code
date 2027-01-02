/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ThreadMetadataReads from "../../orchestration/threadMetadataReads.ts";
import * as WorktreeSetupTracker from "../../../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as CheckpointStore from "../../../checkpointing/CheckpointStore.ts";
import { vi } from "@effect/vitest";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as GitDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../../../config.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../../../orchestration-v2/EventStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerNoTaskFolderPlans } from "../noTaskFolderPlans.testkit.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "../../../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const defaultProject = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...defaultProject,
  id: otherProjectId,
  title: "Other",
} as const;

export const clientLaunchTestAdapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapterShape;

interface ClientLaunchHarnessOptions {
  /** Run launch and delivery against an already running replay worker and its database. */
  readonly execution?: {
    readonly database: Layer.Layer<SqlClient.SqlClient>;
    readonly orchestrator: ReturnType<typeof ProviderReplayHarness.layerWithRegistry<never>>;
  };
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly gitDriver?: GitDriver.GitVcsDriver["Service"];
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
  readonly projectRecord?: import("@t3tools/contracts/project").Project;
  readonly readProject?: ProjectService.ProjectService["Service"]["getById"];
  readonly adapters?: ReadonlyArray<ProviderAdapterShape>;
  readonly serverConfigLayer?: Layer.Layer<ServerConfig.ServerConfig>;
  readonly afterCreate?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly fetchRemote?: GitWorkflow.GitWorkflowService["Service"]["fetchRemote"];
  readonly listRefs?: GitWorkflow.GitWorkflowService["Service"]["listRefs"];
  readonly resolveRemoteTrackingCommitIfExists?: GitWorkflow.GitWorkflowService["Service"]["resolveRemoteTrackingCommitIfExists"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers?: ReadonlyArray<ServerProvider>;
}

export function makeClientLaunchHarness(options: ClientLaunchHarnessOptions = {}) {
  const project = options.projectRecord ?? defaultProject;
  const projectId = project.id;
  const database = options.execution?.database ?? SqlitePersistence.layerMemory;
  const registry = ProviderAdapterRegistry.layerFromAdapters(
    options.adapters ?? [clientLaunchTestAdapter],
  );
  const orchestrator =
    options.execution?.orchestrator ??
    ProviderReplayHarness.layerWithRegistry({ name: "thread-launch" }, registry, {
      databaseLayer: database,
      runEffectWorker: false,
      // The harness exposes its own settings service, which shadows `serverSettings` below.
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
      ...(options.serverConfigLayer === undefined
        ? {}
        : { serverConfigLayer: options.serverConfigLayer }),
    });
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const serverSettings = ServerSettings.layerTest(options.serverSettings);
  const originalThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(orchestrator),
    Layer.provide(receipts),
    Layer.provide(serverSettings),
  );
  const threadManagement = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (service) =>
      ThreadManagement.ThreadManagementService.of({
        ...service,
        dispatch: (command) =>
          service
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.type === "thread.create"
                  ? (options.afterCreate?.(command.threadId) ?? Effect.void)
                  : Effect.void,
              ),
            ),
      }),
    ),
  ).pipe(Layer.provide(originalThreadManagement));
  const outbox = EffectOutbox.layer.pipe(Layer.provide(database));
  const worktreeBranches = new Map<string, string>();
  const createWorktreeImpl: NonNullable<ClientLaunchHarnessOptions["createWorktree"]> =
    options.createWorktree ??
    ((input) =>
      Effect.succeed({
        worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
      } as never));
  const createWorktree = vi.fn((...args: Parameters<typeof createWorktreeImpl>) =>
    createWorktreeImpl(...args).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result.worktree.refName !== null) {
            worktreeBranches.set(result.worktree.path, result.worktree.refName);
          }
        }),
      ),
    ),
  );
  const renameBranchImpl: NonNullable<ClientLaunchHarnessOptions["renameBranch"]> =
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch }));
  const renameBranch = vi.fn((...args: Parameters<typeof renameBranchImpl>) =>
    renameBranchImpl(...args).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          worktreeBranches.set(args[0].cwd, result.branch);
        }),
      ),
    ),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const externalServices = Layer.mergeAll(
    layerNoTaskFolderPlans,
    WorktreeSetupTracker.layer,
    NodeServices.layer,
    options.gitDriver === undefined
      ? Layer.mock(GitDriver.GitVcsDriver)({})
      : Layer.succeed(GitDriver.GitVcsDriver, options.gitDriver),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById:
        options.readProject ??
        ((id) =>
          Effect.succeed(
            id === projectId
              ? Option.some(project)
              : id === otherProjectId
                ? Option.some(otherProject)
                : Option.none(),
          )),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: Effect.succeed,
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: (cwd) => Effect.succeed(cwd),
      listLocalBranchNames: () => Effect.succeed(["main"]),
      createWorktree,
      prepareWorktreeCheckout: () => Effect.succeed(Effect.succeed(null)),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      fetchWorktreeBaseCommit: () =>
        Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
      currentBranch: (cwd) => Effect.succeed(worktreeBranches.get(cwd) ?? "main"),
      hasCommit: options.hasCommit ?? (({ refName }) => Effect.succeed(refName === "main")),
      renameBranch,
      fetchRemote: options.fetchRemote ?? (() => Effect.void),
      listRefs:
        options.listRefs ??
        (() =>
          Effect.succeed({
            refs: [],
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 0,
          })),
      resolveRemoteTrackingCommitIfExists:
        options.resolveRemoteTrackingCommitIfExists ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.die("The origin base must use a single commit lookup"),
      removeWorktree,
      resolveRemoteTrackingCommit: () =>
        Effect.die("The origin base must use a single commit lookup"),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    serverSettings,
    ProviderRegistryMock.layer(options.providers),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  // The composition production installs: these launches never take ordinary checkout custody.
  const launch = ThreadLaunch.layerProduction.pipe(
    Layer.provide(ThreadMetadataReads.layer.pipe(Layer.provide(database))),
    Layer.provide(
      Layer.mergeAll(
        externalServices,
        receipts,
        layerIdAllocator,
        outbox,
        orchestrator,
        // After the replay harness, whose own thread management is a replay stub.
        threadManagement,
        EventStore.layer.pipe(Layer.provide(database)),
      ),
    ),
  );
  const projectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              hasCustomTitle: false,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              autoPull: false,
              pinnedAt: null,
              archivedAt: null,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const titleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(Layer.mergeAll(threadManagement, projectedProjects, externalServices)),
  );
  return {
    layer: Layer.mergeAll(
      launch,
      receipts,
      EventStore.layer.pipe(Layer.provide(database)),
      orchestrator,
      threadManagement,
      titleRegeneration,
      outbox,
      database,
      externalServices,
    ),
    createWorktree,
    removeWorktree,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
  };
}
