import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_RECONCILIATION_CODE,
  RunId,
  RunAttemptId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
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

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
    prefix: "t3-launch-test-",
  }).pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerGitWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerDb),
  );
  const layerThreadManagement = Layer.fresh(ThreadManagement.layer).pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerServerSettings, layerReceipts)),
  );
  const layerWorktreeSetup = WorktreeSetupTracker.layer;
  const layerExternal = Layer.mergeAll(
    layerWorktreeSetup,
    layerGit,
    layerGitWorkflow,
    layerCheckpointStore,
    layerTerminalManager,
    layerServerSettings,
    ProviderRegistry.layerEmpty,
    Layer.succeed(ProjectCloneTracker.ProjectCloneTracker, {
      start: () => Effect.die("unused"),
      cancel: () => Effect.succeed(false),
      retry: () => Effect.succeed(false),
      discard: () => Effect.void,
      get: () => Effect.succeed(null),
      stream: Stream.empty,
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) => {
        setupCalls.push(input);
        return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
      },
    }),
    Layer.succeed(TextGeneration.TextGeneration, {
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
      generateBranchName:
        options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
    }),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.provide(layerGit), Layer.orDie),
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      ensureScratchProject: Effect.die("unused"),
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
      createNamedProject: () => Effect.die("unused"),
    }),
  );
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerProjections,
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(layerNode)),
    ),
  );
  return {
    setupCalls,
    layer: Layer.mergeAll(
      layerLaunch,
      layerThreadManagement,
      layerOutbox,
      layerOrchestrator,
      layerExternal,
    ).pipe(Layer.provideMerge(layerNode)),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "command:launch:concurrent",
          message: "Race me",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("leaves delegated tasks out of the top-level project list", () =>
  withGitRepo("launch-list-filter-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:list:parent",
          thread: "thread:list-parent",
          message: "Hi",
        }),
      );
      const firstRun = (yield* threads.getThreadProjection(parent.threadId)).runs[0]!;
      yield* threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:list:delegate"),
        parentThreadId: parent.threadId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Subtask",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(
        listed.map((row) => row.id),
        [parent.threadId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-retry-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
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
    const first = yield* ThreadMessageIntake.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* ThreadMessageIntake.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* ThreadMessageIntake.sendToThread({
      ...sendInput,
      commandId: CommandId.make("command:send:fresh-after-disable"),
      messageId: MessageId.make("message:send:fresh-after-disable"),
    }).pipe(Effect.flip);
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
