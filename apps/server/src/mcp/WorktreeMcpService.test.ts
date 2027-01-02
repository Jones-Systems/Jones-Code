import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import { acquireRepos, releaseRepos } from "../jones/projectRootRecovery/Checkout.testkit.ts";
import { command as gitCommand } from "../jones/workspaceRetirement/Conformance.testkit.ts";
import { exists } from "../jones/workspaceRetirement/Filesystem.ts";
import * as WorkspaceProvenance from "../jones/workspaceLifecycle/Provenance.ts";
import { LifecycleError } from "../jones/workspaceLifecycle/Protocol.ts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError, type VcsListRefsInput, type VcsRef } from "@t3tools/contracts/git";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WorktreeMcpHandoffInput } from "@t3tools/contracts/worktreeMcp";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: claudeInstanceId,
  driver: claudeDriver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed"),
};

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-worktree-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-test",
    providerInstanceId: claudeInstanceId,
  },
  client: undefined,
  capabilities: new Set(["preview", "worktree"]),
  issuedAt: 1,
};

interface ThreadFixture {
  readonly linkOrigin?: OrchestrationV2ThreadProjection["thread"]["linkOrigin"];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
}

interface HarnessOptions {
  readonly realRefs?: boolean;
  readonly git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>;
  readonly thread?: ThreadFixture;
  readonly currentBranch?: string | null;
  readonly projectNewWorktreesStartFromOrigin?: boolean;
  readonly dispatchDies?: boolean;
  readonly dispatchCause?: unknown;
  readonly dispatchInterrupts?: boolean;
  readonly dispatchGate?: Effect.Effect<void>;
  readonly existingBranchWorktreePath?: string | null;
  readonly worktreeBaseMissing?: boolean;
  // Jones hooks.
  readonly notARepo?: boolean;
  readonly setupScript?: "started" | "dies";
  readonly threadAttachedOnRecheck?: boolean;
  readonly threadArchivedOnRecheck?: boolean;
  readonly threadReadFailsOnRecheck?: boolean;
  readonly createWorktreeGate?: Effect.Effect<void>;
  /** The first worktree creation fails, so the thread stays unbound for a later handoff. */
  readonly createWorktreeFailsOnce?: boolean;
  readonly existsFails?: boolean;
  /** Registers the project at a real checkout instead of the fixed `/repo/project`. */
  readonly workspaceRoot?: string;
  /** Provides the durable conversation handoff, which reads Git before the thread-bound path does. */
  readonly durableHandoff?: boolean;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread ?? {};
  const projectRoot = options.workspaceRoot ?? workspaceRoot;
  const dispatch = vi.fn(
    (
      command: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0],
    ) => command,
  );
  const listLocalBranchNames = vi.fn((_: string) =>
    Effect.succeed(
      options.existingBranchWorktreePath === undefined ? ["dev"] : ["dev", "feature/taken"],
    ),
  );
  const removeWorktree = vi.fn((_: unknown) => Effect.void);
  const deleteLocalBranch = vi.fn((_: unknown) => Effect.void);
  const fetchWorktreeBaseCommit = vi.fn((_: unknown) =>
    options.worktreeBaseMissing
      ? Effect.succeed(null)
      : Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
  );
  let createWorktreeFailures = options.createWorktreeFailsOnce === true ? 1 : 0;
  const createWorktree = vi.fn(
    (input: {
      readonly cwd: string;
      readonly newRefName?: string | undefined;
      readonly path: string | null;
    }) =>
      createWorktreeFailures-- > 0
        ? Effect.fail(
            new GitCommandError({
              operation: "test.createWorktree",
              command: "git worktree add",
              cwd: input.cwd,
              detail: "simulated worktree creation failure",
            }),
          )
        : (options.createWorktreeGate ?? Effect.void).pipe(
            Effect.andThen(
              Effect.succeed({
                worktree: {
                  path: input.path ?? `/worktrees/project/${input.newRefName}`,
                  refName: input.newRefName ?? "detached",
                },
              }),
            ),
          ),
  );
  const listRefs = vi.fn((input: { readonly cwd: string; readonly query?: string | undefined }) =>
    Effect.succeed({
      refs:
        options.existingBranchWorktreePath === undefined
          ? []
          : [
              {
                name: input.query ?? "",
                current: false,
                isDefault: false,
                worktreePath: options.existingBranchWorktreePath,
              },
            ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: options.existingBranchWorktreePath === undefined ? 0 : 1,
    }),
  );
  const refreshAfterCheckout = vi.fn((_: string) => Effect.void);
  const runForThread = vi.fn((input: { readonly worktreePath: string }) =>
    options.setupScript === "dies"
      ? Effect.die(new Error("setup runner defect"))
      : Effect.succeed({
          status: "started",
          async: false,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          writeCompletion: Effect.void,
          terminalId: "setup-terminal",
          cwd: input.worktreePath,
        } as const),
  );

  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-worktree-mcp-test-",
  }).pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    newWorktreesStartFromOrigin: false,
    ...(options.projectNewWorktreesStartFromOrigin === undefined
      ? {}
      : {
          projectSettingsOverrides: {
            [projectId]: {
              newWorktreesStartFromOrigin: options.projectNewWorktreesStartFromOrigin,
            },
          },
        }),
  });
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed(descriptorOf(environmentId, "Worktree Test")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "worktree-mcp-service" },
    ProviderAdapterRegistry.layerFromAdapters([claudeAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerBaseThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerBaseThreads),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:worktree"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Worktree test project",
          workspaceRoot: projectRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("seed:thread:worktree"),
        threadId,
        projectId,
        title: "Worktree test thread",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: thread.branch ?? null,
        worktreePath: thread.worktreePath ?? null,
        ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("seed:run:worktree"),
        threadId,
        messageId: MessageId.make("seed:msg:worktree"),
        text: "Move to a worktree.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    }),
  );
  let threadReads = 0;
  const layerWrappedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        dispatch: (command) =>
          Effect.sync(() => dispatch(command)).pipe(
            Effect.andThen(options.dispatchGate ?? Effect.void),
            Effect.andThen(
              options.dispatchInterrupts
                ? Effect.interrupt
                : options.dispatchDies
                  ? Effect.die(new Error("dispatch defect"))
                  : options.dispatchCause !== undefined
                    ? Effect.fail(
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: options.dispatchCause,
                        }),
                      )
                    : real.dispatch(command),
            ),
          ),
        // Jones: the second read is the handoff's recheck after creating the worktree.
        getThreadRecords: (id, nodes) =>
          Effect.suspend(() => {
            const recheck = ++threadReads > 1;
            if (recheck && options.threadReadFailsOnRecheck === true) {
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: CommandId.make("command:test:recheck"),
                  commandType: "thread.metadata.update",
                }),
              ) as never;
            }
            return real.getThreadRecords(id, nodes).pipe(
              Effect.map((records) =>
                !recheck
                  ? records
                  : options.threadAttachedOnRecheck === true
                    ? {
                        ...records,
                        thread: { ...records.thread, worktreePath: "/worktrees/project/raced" },
                      }
                    : options.threadArchivedOnRecheck === true
                      ? {
                          ...records,
                          thread: {
                            ...records.thread,
                            archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
                          },
                        }
                      : records,
              ),
            );
          }),
      }),
    ),
  );
  // Jones removes a created checkout through task folders, which own the removal fences.
  const layerWrappedTaskFolders = Layer.effect(
    TaskFolders.TaskFolders,
    Effect.map(TaskFolders.TaskFolders, (real) =>
      TaskFolders.TaskFolders.of({
        ...real,
        removeForProjectFolder: (input) => removeWorktree(input),
      }),
    ),
  );
  const layerFileSystem = options.existsFails
    ? FileSystem.layerNoop({
        exists: (path) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "exists",
              pathOrDescriptor: path,
            }),
          ),
      })
    : Layer.empty;
  const layerConversationPolicy = options.durableHandoff
    ? ConversationPolicy.layer.pipe(Layer.provide(layerSupport))
    : Layer.empty;
  const layerWrappedGit = Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitWorkflowService.GitWorkflowService, (real) =>
      GitWorkflowService.GitWorkflowService.of({
        ...real,
        listRefs: options.realRefs ? real.listRefs : listRefs,
        listLocalBranchNames,
        repositoryRoot: (cwd) => Effect.succeed(options.notARepo ? null : cwd),
        currentBranch: () =>
          Effect.succeed(options.currentBranch === undefined ? "dev" : options.currentBranch),
        prepareWorktreeCheckout: () => Effect.succeed(Effect.succeed(null)),
        fetchWorktreeBaseCommit,
        createWorktree,
        removeWorktree,
        deleteLocalBranch,
        ...options.git,
      }),
    ),
  );
  const layerWrappedSetupRunner = Layer.effect(
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) =>
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        ...real,
        runForThread,
      }),
    ),
  );
  const layerVcsBroadcaster = Layer.effect(
    VcsStatusBroadcaster.VcsStatusBroadcaster,
    Effect.map(VcsStatusBroadcaster.VcsStatusBroadcaster, (real) =>
      VcsStatusBroadcaster.VcsStatusBroadcaster.of({
        ...real,
        refreshAfterCheckout,
      }),
    ),
  ).pipe(
    Layer.provide(
      VcsStatusBroadcaster.layer.pipe(
        Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
        Layer.provide(
          BackgroundPolicy.layer.pipe(
            Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
          ),
        ),
      ),
    ),
  );

  const layerWithStores = WorktreeMcpService.layer.pipe(
    Layer.provide(layerFileSystem),
    Layer.provide(layerConversationPolicy),
    Layer.provide(layerSeed),
    Layer.provide(layerWrappedThreads),
    Layer.provide(layerWrappedGit),
    Layer.provide(layerWrappedSetupRunner),
    Layer.provide(layerWrappedTaskFolders),
    Layer.provide(layerVcsBroadcaster),
    Layer.provideMerge(layerSupport),
  );
  const layer = layerWithStores;

  return {
    layer,
    /** Jones: the same build with its stores, for tests that share one database across calls. */
    layerWithStores,
    scope,
    listRefs,
    deleteLocalBranch,
    dispatch,
    refreshAfterCheckout,
    fetchWorktreeBaseCommit,
    createWorktree,
    removeWorktree,
    runForThread,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
  activeRunId: RunId | null = null,
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input, activeRunId);
  }).pipe(Effect.provide(harness.layer));

const runStatus = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.status(harness.scope);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

describe("t3_worktree_handoff", () => {
  it.effect("skips a handoff prompt when Stop reached the calling run before binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:worktree"),
        threadId,
      });
      const result = yield* service.handoff(
        harness.scope,
        { branch: "feature/stopped" },
        caller.id,
      );
      expect(result.continuation).toEqual({ status: "skipped" });
      const after = yield* orchestrator.getThreadProjection(threadId);
      expect(after.thread.worktreePath).toBe(result.worktreePath);
      expect(after.runs.map((run) => run.id)).toEqual([caller.id]);
    }).pipe(Effect.provide(harness.layer));
  });

  // Jones: once the binding is issued its outcome decides the checkout, so a refused late
  // handoff keeps the worktree it created instead of removing it.
  it.effect("refuses a late handoff when another run has taken over the thread", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        runHandoff(harness, { branch: "feature/late" }, RunId.make("run:previous")),
      );
      expectTypedFailure(exit, { code: "operation_failed" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  // regression: #22971 a separate send let the detach settle the run before its follow-up existed
  it.effect("commits the continuation with the thread binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* service.handoff(harness.scope, { branch: "feature/continue" }, caller.id);
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: expect.objectContaining({ resumeRunId: caller.id }),
        }),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails when the thread is already attached to a worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/existing", worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/second" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "already_in_worktree",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("names the checkout of a taken branch or the branch blocking a handoff", () => {
    const harness = makeHarness({ existingBranchWorktreePath: "/elsewhere/checkout" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/taken" }));
      expectTypedFailure(exit, {
        code: "invalid_request",
        message: expect.stringMatching(/feature\/taken.*already exists.*\/elsewhere\/checkout/s),
      });
      for (const [branch, blocker] of [
        ["dev/login", "dev"],
        ["feature", "feature/taken"],
      ] as const) {
        const conflict = yield* Effect.exit(runHandoff(harness, { branch, startFromOrigin: true }));
        expectTypedFailure(conflict, {
          code: "invalid_request",
          message: expect.stringContaining(
            `'${branch}' conflicts with existing branch '${blocker}'`,
          ),
        });
      }
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.fetchWorktreeBaseCommit).not.toHaveBeenCalled();
    });
  });

  it.effect("propagates an interrupted dispatch without rolling back the worktree", () => {
    const harness = makeHarness({ dispatchInterrupts: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-int" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("falls back to the local base when no remote holds it", () => {
    const harness = makeHarness({ worktreeBaseMissing: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/local-fallback",
        baseRef: "dev",
        startFromOrigin: true,
      });
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ refName: "dev", baseRefName: "dev" }),
      );
      expect(result.startedFromOrigin).toBe(false);
    });
  });

  it.effect("defaults startFromOrigin to the project's override", () => {
    const harness = makeHarness({ projectNewWorktreesStartFromOrigin: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/project-origin" });
      expect(harness.fetchWorktreeBaseCommit).toHaveBeenCalled();
      expect(result.startedFromOrigin).toBe(true);
    });
  });

  it.effect("skips prepareWorktreeCheckout for managed handoff destinations", () => {
    const prepareWorktreeCheckout = vi.fn(() => Effect.succeed(Effect.succeed(null)));
    const harness = makeHarness({
      git: { prepareWorktreeCheckout },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/no-prepare",
        startFromOrigin: true,
      });
      expect(result.startedFromOrigin).toBe(true);
      expect(prepareWorktreeCheckout).not.toHaveBeenCalled();
    });
  });

  it.effect("retains the created worktree when the issued thread update dies with a defect", () => {
    const harness = makeHarness({ dispatchDies: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-defect" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
      expect(harness.deleteLocalBranch).not.toHaveBeenCalled();
    });
  });

  it.effect.each([
    {
      cause: "The current session is still running background agents or commands.",
      reason: "The current session is still running background agents or commands.",
    },
    {
      cause: new Error("internal diagnostics /secret/path"),
      reason: "The operation could not be completed.",
    },
  ])("reports only the orchestrator's own rejection text (%#)", ({ cause, reason }) => {
    const harness = makeHarness({ dispatchCause: cause });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-rejected" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "operation_failed",
        message: `Unable to re-point the thread at the worktree: ${reason}`,
      });
    });
  });

  it.effect("skips the setup script when the handoff lacks project command permission", () => {
    const harness = makeHarness({
      thread: {
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/linked" });
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  it.effect("re-checks attachment after creating the worktree and backs out on a race", () => {
    const harness = makeHarness({ threadAttachedOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/raced" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
      expect(harness.createWorktree).toHaveBeenCalledTimes(1);
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/raced",
        force: false,
      });
      expect(harness.deleteLocalBranch).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        refName: "feature/raced",
        force: false,
      });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("removes the created worktree when the recheck read fails", () => {
    const harness = makeHarness({ threadReadFailsOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/recheck-fails" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/recheck-fails",
        force: false,
      });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("backs out when the thread is archived during worktree creation", () => {
    const harness = makeHarness({ threadArchivedOnRecheck: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/archived-race" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/archived-race",
        force: false,
      });
    });
  });

  it.effect("runs the setup script even when interrupted during the binding dispatch", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({
        dispatchGate: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
        ),
      });

      const fiber = yield* Effect.forkChild(runHandoff(harness, { branch: "feature/interrupted" }));
      yield* Deferred.await(reached);
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.await(fiber);
      yield* Fiber.join(interruption);

      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.runForThread).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("creates the worktree in the managed directory even when a call names a path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const input = yield* decodeHandoffInput({
        branch: "feature/elsewhere",
        path: "/home/user/.ssh/checkout",
      });
      const result = yield* runHandoff(harness, input);
      expect(harness.createWorktree).toHaveBeenCalledWith(expect.objectContaining({ path: null }));
      expect(result.worktreePath).toBe("/worktrees/project/feature/elsewhere");
    });
  });

  it.effect("releases the per-thread guard after a failed handoff", () => {
    const harness = makeHarness({
      thread: { worktreePath: "/worktrees/project/existing" },
    });
    // Jones: the layer stays open across both calls, since closing it releases the seeded thread.
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;

      const first = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/guard-1" }, null),
      );
      expectTypedFailure(first, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
      const second = yield* Effect.exit(
        service.handoff(harness.scope, { branch: "feature/guard-2" }, null),
      );
      expectTypedFailure(second, { _tag: "WorktreeMcpFailure", code: "already_in_worktree" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("serializes concurrent handoffs for the same thread", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({ createWorktreeGate: Deferred.await(gate) });
      yield* Effect.gen(function* () {
        const service = yield* WorktreeMcpService.WorktreeMcpService;

        const first = yield* Effect.forkChild(
          Effect.exit(service.handoff(harness.scope, { branch: "feature/race-1" }, null)),
        );
        yield* Effect.yieldNow;

        const second = yield* Effect.exit(
          service.handoff(harness.scope, { branch: "feature/race-2" }, null),
        );
        expectTypedFailure(second, { _tag: "WorktreeMcpFailure", code: "handoff_in_progress" });

        yield* Deferred.succeed(gate, undefined);
        const firstExit = yield* Fiber.join(first);
        expect(Exit.isSuccess(firstExit)).toBe(true);
        expect(harness.createWorktree).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("reports a setup script defect without failing the handoff", () => {
    const harness = makeHarness({ setupScript: "dies" });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/setup-dies" });
      expect(result.setupScript).toEqual({ status: "failed", detail: "setup runner defect" });
      expect(harness.dispatch).toHaveBeenCalled();
    });
  });
});

describe("project root recovery before the handoff reads Git", () => {
  const repos = Effect.acquireRelease(Effect.promise(acquireRepos), (acquired) =>
    Effect.promise(() => releaseRepos(acquired)),
  );

  // One build per case, so its handoffs and reads share the harness database.
  const build = (harness: ReturnType<typeof makeHarness>) =>
    Effect.map(Layer.build(harness.layerWithStores), (context) => ({
      handoff: (
        input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
      ) =>
        Effect.gen(function* () {
          const service = yield* WorktreeMcpService.WorktreeMcpService;
          return yield* service.handoff(harness.scope, input, null);
        }).pipe(Effect.provideContext(context)),
      read: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        effect.pipe(Effect.provideContext(context)),
    }));

  const recoveryState = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ state: string }>`
      SELECT state FROM jones_project_root_recoveries WHERE project_id = ${projectId}`;
    return rows[0]?.state ?? null;
  });

  const recordedBranch = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ branch: string | null }>`
      SELECT branch FROM jones_project_root_facts WHERE project_id = ${projectId}`;
    return rows[0]?.branch ?? null;
  });

  // The incident: a cleanup tool removed the project root's worktree together with its registration.
  const deleteRoot = (acquired: { readonly bare: string; readonly root: string }) =>
    Effect.promise(() =>
      gitCommand(acquired.bare, ["worktree", "remove", "--force", acquired.root]),
    );

  it.effect("recreates a deleted project root before the thread handoff runs Git in it", () =>
    Effect.gen(function* () {
      const acquired = yield* repos;
      const presentAtGit: Array<boolean> = [];
      const harness = makeHarness({
        workspaceRoot: acquired.root,
        // The first handoff stops after Git, so the thread stays unbound for the second.
        createWorktreeFailsOnce: true,
        git: {
          repositoryRoot: (cwd) =>
            Effect.promise(() => exists(cwd)).pipe(
              Effect.tap((present) => Effect.sync(() => presentAtGit.push(present))),
              Effect.as(cwd),
            ),
        },
      });
      const { handoff, read } = yield* build(harness);
      // A handoff in a present root records the facts a later recovery needs.
      const first = yield* handoff({ branch: "feature/first", runSetupScript: false }).pipe(
        Effect.exit,
      );
      expectTypedFailure(first, { code: "operation_failed" });
      expect(yield* read(recordedBranch)).toBe("work/adoption");
      yield* deleteRoot(acquired);
      const result = yield* handoff({ branch: "feature/second", runSetupScript: false });
      expect(result.branch).toBe("feature/second");
      expect(presentAtGit).toEqual([true, true]);
      expect(yield* read(recoveryState)).toBe("recreated");
      expect(harness.createWorktree).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: acquired.root }),
      );
    }),
  );

  it.effect("recreates a deleted project root before the durable handoff runs Git in it", () =>
    Effect.gen(function* () {
      const acquired = yield* repos;
      const presentAtGit: Array<boolean> = [];
      // Stops the handoff at its first Git read, which is all this case proves.
      const harness = makeHarness({
        workspaceRoot: acquired.root,
        durableHandoff: true,
        git: {
          localStatus: (input) =>
            Effect.promise(() => exists(input.cwd)).pipe(
              Effect.tap((present) => Effect.sync(() => presentAtGit.push(present))),
              Effect.andThen(
                Effect.fail(
                  new GitCommandError({
                    operation: "test.localStatus",
                    command: "git status",
                    cwd: input.cwd,
                    detail: "stop after the first Git read",
                  }),
                ),
              ),
            ),
        },
      });
      const { handoff, read } = yield* build(harness);
      const first = yield* handoff({ branch: "feature/first" }).pipe(Effect.exit);
      expectTypedFailure(first, { code: "operation_failed" });
      expect(yield* read(recordedBranch)).toBe("work/adoption");
      yield* deleteRoot(acquired);
      const second = yield* handoff({ branch: "feature/first" }).pipe(Effect.exit);
      expectTypedFailure(second, { code: "operation_failed" });
      expect(presentAtGit).toEqual([true, true]);
      expect(yield* read(recoveryState)).toBe("recreated");
    }),
  );

  it.effect("leaves an unrecoverable missing root to the handoff's own Git error", () =>
    Effect.gen(function* () {
      const acquired = yield* repos;
      const missing = `${acquired.base}/never-recorded`;
      const harness = makeHarness({ workspaceRoot: missing, notARepo: true });
      const { handoff, read } = yield* build(harness);
      const exit = yield* handoff({ branch: "feature/none" }).pipe(Effect.exit);
      expectTypedFailure(exit, { code: "invalid_request" });
      expect(yield* Effect.promise(() => exists(missing))).toBe(false);
      expect(yield* read(recoveryState)).toBeNull();
    }),
  );
});

describe("t3_worktree_status", () => {
  it.effect("reports an attached thread's worktree and branch", () => {
    const harness = makeHarness({
      thread: {
        worktreePath: "/worktrees/project/existing",
        branch: "feature/existing",
      },
      projectNewWorktreesStartFromOrigin: true,
      git: { currentBranch: () => Effect.succeed("feature/existing") },
    });
    return Effect.gen(function* () {
      const result = yield* runStatus(harness);
      expect(result).toMatchObject({
        attached: true,
        worktreePath: "/worktrees/project/existing",
        branch: "feature/existing",
        defaultStartFromOrigin: true,
      });
    });
  });
});

it.effect("native status survives optional provenance storage failure", () => {
  const harness = makeHarness({
    thread: { worktreePath: "/worktrees/existing", branch: "work" },
    git: { currentBranch: () => Effect.succeed("work") },
  });
  return Effect.gen(function* () {
    const result = yield* runStatus(harness);
    expect(result.attached).toBe(true);
    expect(result.worktreePath).toBe("/worktrees/existing");
    expect(result.branch).toBe("work");
    expect(result.provenance).toBeUndefined();
  }).pipe(
    Effect.provideService(WorkspaceProvenance.Provenance, {
      capture: () => Effect.fail(new LifecycleError({ reason: "storage" })),
      lookup: () => Effect.fail(new LifecycleError({ reason: "storage" })),
      record: () => Effect.void,
    }),
  );
});

describe("t3_worktree_list", () => {
  const listRefs = (harness: ReturnType<typeof makeHarness>, worktreePath: string | null) =>
    Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.listRefs({ worktreePath, workspaceRoot });
    }).pipe(Effect.provide(harness.layer));

  it.effect("lists refs from the thread's worktree, or the project root once it was removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "worktree-list-" });
      const harness = makeHarness();
      yield* listRefs(harness, worktreePath);
      yield* listRefs(harness, `${worktreePath}/removed`);
      expect(harness.listRefs.mock.calls.map(([input]) => input.cwd)).toEqual([
        worktreePath,
        workspaceRoot,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails instead of falling back when the worktree cannot be checked", () => {
    const harness = makeHarness({ existsFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(listRefs(harness, "/worktrees/project/unreadable"));
      expectTypedFailure(exit, { _tag: "PlatformError" });
      expect(harness.listRefs).not.toHaveBeenCalled();
    });
  });

  const threadListScope: McpInvocationContext.McpInvocationScope = {
    ...scope,
    capabilities: new Set(["preview", "worktree", "orchestration"]),
  };

  const outsideScope = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
    environmentId,
    requestNamespace: linked ? "client:linked-worktree-test" : "client:outside-worktree-test",
    thread: undefined,
    client: {
      sessionId: linked ? "linked-worktree-test" : "outside-worktree-test",
      label: linked ? "Linked Peer" : "CLI Client",
      access: "full-access",
      linked,
    },
    capabilities: new Set(["preview", "worktree", "orchestration"]),
    issuedAt: 1,
  });

  const sampleRefs: ReadonlyArray<VcsRef> = [
    {
      name: "main",
      isRemote: false,
      upstreamRef: "refs/remotes/origin/main",
      current: true,
      isDefault: true,
      worktreePath: workspaceRoot,
    },
    {
      name: "feature/active",
      isRemote: false,
      upstreamRef: "refs/remotes/origin/feature/active",
      current: false,
      isDefault: false,
      worktreePath: "/worktrees/project/feature/active",
    },
    {
      name: "feature/plain",
      isRemote: false,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
    {
      name: "origin/release",
      isRemote: true,
      remoteName: "origin",
      upstreamRef: "refs/remotes/origin/release",
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];

  const makeRealistic100Refs = (): ReadonlyArray<VcsRef> => [
    {
      name: "main",
      isRemote: false,
      upstreamRef: "refs/remotes/origin/main",
      current: true,
      isDefault: true,
      worktreePath: workspaceRoot,
    },
    ...Array.from({ length: 4 }, (_, index) => {
      const slug = `work/feature-${String(index + 1).padStart(2, "0")}`;
      return {
        name: slug,
        isRemote: false,
        upstreamRef: `refs/remotes/origin/${slug}`,
        current: false,
        isDefault: false,
        worktreePath: `/worktrees/project/${slug}`,
      };
    }),
    ...Array.from({ length: 45 }, (_, index) => ({
      name: `work/branch-${String(index + 1).padStart(2, "0")}`,
      isRemote: false,
      current: false,
      isDefault: false,
      worktreePath: null,
    })),
    ...Array.from({ length: 50 }, (_, index) => ({
      name: `origin/work/remote-${String(index + 1).padStart(2, "0")}`,
      isRemote: true,
      remoteName: "origin",
      current: false,
      isDefault: false,
      worktreePath: null,
    })),
  ];

  const pagedGitListRefs = (allRefs: ReadonlyArray<VcsRef>) =>
    vi.fn((input: VcsListRefsInput) => {
      const pageLimit = input.limit ?? 100;
      const cursor = input.cursor ?? 0;
      const page = allRefs.slice(cursor, cursor + pageLimit);
      const nextCursor = cursor + pageLimit < allRefs.length ? cursor + pageLimit : null;
      return Effect.succeed({
        isAtRepositoryRoot: true,
        refs: page,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor,
        totalCount: allRefs.length,
      });
    });

  type WorktreeListCallInput = {
    readonly environmentId?: EnvironmentId;
    readonly threadId?: ThreadId;
    readonly provenancePath?: string;
    readonly query?: string;
    readonly cursor?: number;
    readonly limit?: number;
    readonly refKind?: "all" | "local" | "remote";
    readonly includeMatchingRemoteRefs?: boolean;
  };

  const callWorktreeListTool = (
    harness: ReturnType<typeof makeHarness>,
    callerScope: McpInvocationContext.McpInvocationScope,
    input: WorktreeListCallInput,
    options?: {
      readonly peerForwardCall?: PeerForwarding.PeerForwarding["Service"]["call"];
      readonly emptyProvenance?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const handlersLayer = McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer);
      const providedHandlers =
        options?.peerForwardCall === undefined
          ? handlersLayer
          : handlersLayer.pipe(
              Layer.provide(
                Layer.effect(
                  PeerForwarding.PeerForwarding,
                  Effect.map(PeerForwarding.PeerForwarding, (real) =>
                    PeerForwarding.PeerForwarding.of({
                      ...real,
                      call: options.peerForwardCall!,
                    }),
                  ),
                ),
              ),
            );
      const toolkit = yield* WorktreeToolkit.pipe(Effect.provide(providedHandlers));
      const call = toolkit.handle("t3_worktree_list", input).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
      );
      return yield* options?.emptyProvenance === true
        ? call.pipe(
            Effect.provideService(WorkspaceProvenance.Provenance, {
              capture: () => Effect.fail(new LifecycleError({ reason: "storage" })),
              lookup: () => Effect.succeed([]),
              record: () => Effect.void,
            }),
          )
        : call;
    }).pipe(Effect.provide(harness.layer));

  it.effect(
    "defaults thread callers to limit 25 and slims ref rows while preserving envelope metadata",
    () => {
      const gitListRefs = pagedGitListRefs(sampleRefs);
      const harness = makeHarness({ git: { listRefs: gitListRefs } });
      return Effect.gen(function* () {
        const result = yield* callWorktreeListTool(
          harness,
          threadListScope,
          {},
          {
            emptyProvenance: true,
          },
        );
        expect(gitListRefs).toHaveBeenCalledTimes(1);
        expect(gitListRefs.mock.calls[0]?.[0].limit).toBe(25);
        expect(result).toEqual({
          isAtRepositoryRoot: true,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: 4,
          provenance: [],
          refs: [
            {
              name: "main",
              upstreamRef: "refs/remotes/origin/main",
              current: true,
              isDefault: true,
              worktreePath: workspaceRoot,
            },
            {
              name: "feature/active",
              upstreamRef: "refs/remotes/origin/feature/active",
              worktreePath: "/worktrees/project/feature/active",
            },
            {
              name: "feature/plain",
            },
            {
              name: "origin/release",
              isRemote: true,
              remoteName: "origin",
              upstreamRef: "refs/remotes/origin/release",
            },
          ],
        });
        if (!("refs" in result)) return expect.fail("Expected a WorktreeListTool success result");
        expect(Object.keys(result.refs[2]!)).toEqual(["name"]);
      });
    },
  );

  it.effect("honors an explicit limit from a thread caller while still slimming ref rows", () => {
    const gitListRefs = pagedGitListRefs(sampleRefs);
    const harness = makeHarness({ git: { listRefs: gitListRefs } });
    return Effect.gen(function* () {
      const result = yield* callWorktreeListTool(harness, threadListScope, { limit: 100 });
      expect(gitListRefs).toHaveBeenCalledTimes(1);
      expect(gitListRefs.mock.calls[0]?.[0].limit).toBe(100);
      if (!("refs" in result)) return expect.fail("Expected a WorktreeListTool success result");
      expect(result.refs).toEqual([
        {
          name: "main",
          upstreamRef: "refs/remotes/origin/main",
          current: true,
          isDefault: true,
          worktreePath: workspaceRoot,
        },
        {
          name: "feature/active",
          upstreamRef: "refs/remotes/origin/feature/active",
          worktreePath: "/worktrees/project/feature/active",
        },
        { name: "feature/plain" },
        {
          name: "origin/release",
          isRemote: true,
          remoteName: "origin",
          upstreamRef: "refs/remotes/origin/release",
        },
      ]);
    });
  });

  it.effect.each([false, true])(
    "keeps unmodified limit and full VcsRef rows for outside/linked callers (linked=%s)",
    (linked) => {
      const gitListRefs = pagedGitListRefs(sampleRefs);
      const harness = makeHarness({ git: { listRefs: gitListRefs } });
      return Effect.gen(function* () {
        const result = yield* callWorktreeListTool(harness, outsideScope(linked), { threadId });
        expect(gitListRefs).toHaveBeenCalledTimes(1);
        expect(gitListRefs.mock.calls[0]?.[0].limit).toBeUndefined();
        expect(result).toEqual({
          isAtRepositoryRoot: true,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: 4,
          refs: sampleRefs,
        });
      });
    },
  );

  it.effect(
    "slims peer-forwarded replies for thread callers without changing nextCursor and leaves outside callers unslimmed",
    () => {
      const remoteEnvironmentId = EnvironmentId.make("environment-remote-peer");
      const decodeSuccess = Schema.decodeUnknownEffect(
        WorktreeToolkit.tools.t3_worktree_list.successSchema,
      );
      const remotePayload = {
        isAtRepositoryRoot: true,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: 4,
        totalCount: 40,
        refs: sampleRefs,
      };
      const forwardCall = vi.fn(() => decodeSuccess(remotePayload).pipe(Effect.orDie));
      const harness = makeHarness();
      return Effect.gen(function* () {
        const threadResult = yield* callWorktreeListTool(
          harness,
          threadListScope,
          { environmentId: remoteEnvironmentId, threadId },
          { peerForwardCall: forwardCall as never },
        );
        const outsideResult = yield* callWorktreeListTool(
          harness,
          outsideScope(false),
          { environmentId: remoteEnvironmentId, threadId },
          { peerForwardCall: forwardCall as never },
        );
        expect(forwardCall).toHaveBeenCalledTimes(2);
        expect(threadResult).toEqual({
          isAtRepositoryRoot: true,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: 4,
          totalCount: 40,
          refs: [
            {
              name: "main",
              upstreamRef: "refs/remotes/origin/main",
              current: true,
              isDefault: true,
              worktreePath: workspaceRoot,
            },
            {
              name: "feature/active",
              upstreamRef: "refs/remotes/origin/feature/active",
              worktreePath: "/worktrees/project/feature/active",
            },
            { name: "feature/plain" },
            {
              name: "origin/release",
              isRemote: true,
              remoteName: "origin",
              upstreamRef: "refs/remotes/origin/release",
            },
          ],
        });
        expect(outsideResult).toEqual(remotePayload);
      });
    },
  );

  it.effect(
    "measures deterministic UTF-8 byte reduction on a realistic 100-ref repository fixture",
    () => {
      const refs100 = makeRealistic100Refs();
      const gitListRefs = pagedGitListRefs(refs100);
      const harness = makeHarness({ git: { listRefs: gitListRefs } });
      return Effect.gen(function* () {
        const outsideDefault = yield* callWorktreeListTool(harness, outsideScope(false), {
          threadId,
        });
        const threadDefault = yield* callWorktreeListTool(harness, threadListScope, {});
        const threadExplicit100 = yield* callWorktreeListTool(harness, threadListScope, {
          limit: 100,
        });

        const full100Bytes = Buffer.byteLength(JSON.stringify(outsideDefault), "utf8");
        const slim25Bytes = Buffer.byteLength(JSON.stringify(threadDefault), "utf8");
        const slim100Bytes = Buffer.byteLength(JSON.stringify(threadExplicit100), "utf8");

        if (
          !("refs" in outsideDefault) ||
          !("refs" in threadDefault) ||
          !("refs" in threadExplicit100)
        )
          return expect.fail("Expected WorktreeListTool success results");

        expect(outsideDefault.refs).toHaveLength(100);
        expect(outsideDefault.nextCursor).toBeNull();
        expect(threadDefault.refs).toHaveLength(25);
        expect(threadDefault.nextCursor).toBe(25);
        expect(threadDefault.totalCount).toBe(100);
        expect(threadExplicit100.refs).toHaveLength(100);
        expect(threadExplicit100.nextCursor).toBeNull();

        expect({ full100Bytes, slim25Bytes, slim100Bytes }).toEqual({
          full100Bytes: 11589,
          slim25Bytes: 1271,
          slim100Bytes: 5473,
        });
      });
    },
  );
});

describe("t3_worktree_status", () => {
  // regression: #51676 status returned the recorded branch after the agent switched it in the shell
  it.effect("reports the branch Git has checked out in the thread's worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/start", worktreePath: "/worktrees/project/feature/start" },
      currentBranch: "feature/switched",
      git: { currentBranch: () => Effect.succeed("feature/switched") },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const result = yield* service.status(harness.scope);
      expect(result.branch).toBe("feature/switched");
      expect(harness.refreshAfterCheckout).toHaveBeenCalledWith("/worktrees/project/feature/start");
    }).pipe(Effect.provide(harness.layer));
  });
});

it.live("lists project branches when a removed worktree folder keeps leftovers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-list-" });
    const repo = `${tmp}/repo`;
    const worktreePath = `${tmp}/feature`;
    yield* fs.makeDirectory(repo);
    for (const args of [
      ["init", "-b", "main"],
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ],
      ["worktree", "add", "-b", "feature", worktreePath],
      ["worktree", "remove", worktreePath],
    ])
      yield* git.execute({ operation: "list-test", cwd: repo, args });
    yield* fs.makeDirectory(`${worktreePath}/node_modules`, { recursive: true });

    const result = yield* service.listRefs({ workspaceRoot: repo, worktreePath });
    expect(result.refs.map((ref) => ref.name).sort()).toEqual(["feature", "main"]);
  }).pipe(Effect.provide(makeHarness({ realRefs: true }).layer), Effect.scoped),
);
