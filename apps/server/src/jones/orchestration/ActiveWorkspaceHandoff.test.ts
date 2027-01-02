/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as FileSystem from "effect/FileSystem";
import * as NodeOS from "node:os";
import * as Path from "effect/Path";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Failure from "@t3tools/provider-core/server/failure";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStart.testkit.ts";
import { layerNoTaskFolders } from "./ProviderTurnStart.testkit.ts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlClient from "effect/sql/SqlClient";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as Executor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Legacy from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Worktree from "../../mcp/WorktreeMcpService.ts";
import * as BackgroundCompactionService from "../../orchestration-v2/BackgroundCompactionService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as Setup from "../../project/ProjectSetupScriptRunner.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsStatus from "../../vcs/VcsStatusBroadcaster.ts";
import { restartStopRequested } from "../../orchestration-v2/RestartContinuation.ts";
import * as Conversation from "../conversationWorkspace/ConversationPolicy.ts";
import * as DutyIdentity from "../workspaceRetirement/DutyIdentity.ts";
import * as Filesystem from "../workspaceRetirement/Filesystem.ts";
import * as Reservation from "../workspaceRetirement/Reservation.ts";
import * as Delegation from "./WorkspaceHandoffDelegation.testkit.ts";
import { WORKSPACE_CHANGED_REASON } from "./WorkspaceInterrupt.ts";

vi.mock("@t3tools/provider-core/server/failure", { spy: true });
vi.mock("effect/Layer", { spy: true });

// None of these active-handoff scenarios assert on Effect logs, tracing spans, or git checkpoints.
const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set()),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(References.TracerEnabled, false),
  );

beforeAll(() =>
  Effect.gen(function* () {
    const scratchWorkspaces = new Set<string>();
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("ActiveWorkspaceHandoff.scratchWorkspace")(function* (
      name: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-orchestrator-v2-${name}-` });
      scratchWorkspaces.add(dir);
      yield* Effect.addFinalizer(() => Effect.sync(() => scratchWorkspaces.delete(dir)));
      return dir;
    }, Effect.provide(NodeServices.layer));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    const sharedSupportContext = yield* Layer.build(ProviderTurnStartFixtures.layer);
    const workspaceSpy = vi
      .spyOn(ProviderTurnStartServiceTestkit, "layerWorkspace", "get")
      .mockReturnValue(
        Layer.mergeAll(
          Layer.succeedContext(sharedSupportContext),
          BackgroundCompactionService.layer,
          ThreadViewers.layer,
        ),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => workspaceSpy.mockRestore()));
    const hostCwd = process.cwd();
    const cachedCwdIdentity = yield* Effect.promise(() => DutyIdentity.dutyIdentity(hostCwd));
    const cachedHolderIdentity = yield* Effect.promise(() => Reservation.holderIdentity());
    const tmpRoot = NodeOS.tmpdir();
    const tmpSep = tmpRoot.includes("\\") ? "\\" : "/";
    const tmpPrefix = tmpRoot.endsWith(tmpSep) ? tmpRoot : `${tmpRoot}${tmpSep}`;
    const hostGitCache = new Map<string, Promise<Buffer>>();
    const originalGit = Filesystem.git;
    const gitSpy = vi.spyOn(Filesystem, "git").mockImplementation((cwd, args, timeout) => {
      if (cwd === hostCwd) {
        const key = args.join("\0");
        let cached = hostGitCache.get(key);
        if (cached === undefined) {
          cached = originalGit(cwd, args, timeout);
          hostGitCache.set(key, cached);
        }
        return cached;
      }
      return originalGit(cwd, args, timeout);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => gitSpy.mockRestore()));
    const holderSpy = vi
      .spyOn(Reservation, "holderIdentity")
      .mockImplementation(() => Promise.resolve(cachedHolderIdentity));
    yield* Effect.addFinalizer(() => Effect.sync(() => holderSpy.mockRestore()));
    const originalMakeVcsDriver = GitVcsDriver.makeVcsDriver;
    const vcsSpy = vi.spyOn(GitVcsDriver, "makeVcsDriver", "get").mockReturnValue(
      originalMakeVcsDriver.pipe(
        Effect.map((driver) => ({
          ...driver,
          // These handoff tests mock GitWorkflow/VcsStatus and never assert on git checkpoints;
          // skipping repository detection avoids host .git lock contention and redundant spawns.
          detectRepository: () => Effect.succeed(null),
        })),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => vcsSpy.mockRestore()));
    const originalDutyIdentity = DutyIdentity.dutyIdentity;
    const dutySpy = vi.spyOn(DutyIdentity, "dutyIdentity").mockImplementation((worktree) => {
      if (worktree === hostCwd) return Promise.resolve(cachedCwdIdentity);
      if (
        scratchWorkspaces.has(worktree) ||
        worktree === tmpRoot ||
        worktree.startsWith(tmpPrefix)
      ) {
        return Promise.resolve({
          status: "unbound" as const,
          reason: "native_worktree_identity_unavailable" as const,
          nextAction: `Observe the native root and Git directory for ${worktree} through this duty's owner, or record its actual completion/drain; then reevaluate this target.`,
        });
      }
      return originalDutyIdentity(worktree);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => dutySpy.mockRestore()));
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : original(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }),
);

const threadId = ThreadId.make("thread:active-workspace-handoff");
const projectId = ProjectId.make("project:active-workspace-handoff");
const driver = ProviderDriverKind.make("claudeAgent");
const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "synthetic" };
const requestId = "handoff-regression";
const handoffInput = {
  branch: "work/handoff-regression",
  startFromOrigin: false,
  runSetupScript: false,
  clientRequestId: requestId,
};
const legacyHandoffInput = { ...handoffInput, continuationPrompt: "continue" };
const request = (automatic: boolean) =>
  JSON.stringify({
    callerThreadId: threadId,
    branch: handoffInput.branch,
    baseRef: null,
    startFromOrigin: false,
    runSetupScript: false,
    continuationPrompt: automatic ? null : "continue",
    continuationAttachments: [],
  });

it.live.each([
  "automatic agent resume",
  "handoff",
  "handoff after background work",
  "handoff without terminal",
  "handoff unresponsive",
  "settlement identity guards",
  "unexpected failure",
  "failure before planning",
  "failure after planning",
  "failure after lease",
] as const)("active workspace transition: %s", (scenario) =>
  Effect.gen(function* () {
    const automatic =
      scenario === "automatic agent resume" || scenario === "handoff after background work";
    let background: "busy" | "unavailable" | "idle" =
      scenario === "handoff after background work" ? "busy" : "idle";
    const started = yield* Deferred.make<void>();
    const noTerminal =
      scenario === "failure after lease" || scenario === "handoff without terminal";
    const terminalWait = yield* Deferred.make<void>();
    let interrupted = false;
    const detached = yield* Deferred.make<void>();
    const failureReached = yield* Deferred.make<void>();
    const runtimeClosed = yield* Deferred.make<void>();
    const allowFailureFinalization = yield* Deferred.make<void>();
    const handoffControlStarted = yield* Deferred.make<void>();
    const allowHandoffControl = yield* Deferred.make<void>();
    const detachStarted = yield* Deferred.make<void>();
    const leaseAcquired = yield* Deferred.make<void>();
    const streamFailureObserved = yield* Deferred.make<void>();
    let injectedFailure: Adapter.ProviderAdapterEventStreamError | undefined;
    const failures =
      yield* Queue.unbounded<
        Queue.Queue<Adapter.ProviderAdapterEvent, Adapter.ProviderAdapterEventStreamError>
      >();
    const unresponsiveFinished = yield* Deferred.make<void>();
    let starts = 0;
    const unused = () => Effect.die("Unexpected fake-provider operation");
    const adapter = Adapter.ProviderAdapter.of({
      instanceId: selection.instanceId,
      driver,
      getCapabilities: Effect.fn("ActiveWorkspaceHandoff.getCapabilities")(() =>
        Effect.succeed(ClaudeProviderCapabilities),
      ),
      planSelectionTransition: Effect.fn("ActiveWorkspaceHandoff.planSelectionTransition")(() =>
        Effect.succeed({ type: "apply_on_next_turn" } as const),
      ),
      openSession: Effect.fn("ActiveWorkspaceHandoff.openSession")(function* (input) {
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(runtimeClosed, undefined).pipe(Effect.asVoid),
        );
        const events = yield* Queue.unbounded<
          Adapter.ProviderAdapterEvent,
          Adapter.ProviderAdapterEventStreamError
        >();
        yield* Queue.offer(failures, events);
        const now = yield* DateTime.now;
        const generation =
          input.runtimeLifecycle === undefined
            ? "synthetic"
            : yield* input.runtimeLifecycle.reserve(input.threadId);
        if (input.runtimeLifecycle !== undefined)
          yield* input.runtimeLifecycle.admit({
            runtimeGeneration: generation,
            threadId: input.threadId,
          });
        const bind = (providerThread: OrchestrationV2ProviderThread) => {
          const identity = {
            runtimeGeneration: generation,
            requested: Adapter.requestedRuntimeIdentity(selection, driver),
            observed: Adapter.unobservedRuntimeIdentity(),
          };
          return input.runtimeLifecycle === undefined
            ? Effect.succeed({ ...providerThread, runtimeIdentity: identity })
            : input.runtimeLifecycle.bind({ providerThread, ...identity });
        };
        let active: Parameters<Adapter.ProviderAdapterSessionRuntime["startTurn"]>[0] | undefined;
        const terminal = (turn: NonNullable<typeof active>, status: "completed" | "interrupted") =>
          Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: ProviderTurnId.make(`turn:${turn.runId}`),
            runOrdinal: turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          }).pipe(Effect.asVoid);
        return {
          instanceId: selection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: selection.instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            model: selection.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          hasPendingBackgroundWork: Effect.suspend(() =>
            background === "unavailable"
              ? Effect.die("probe failed")
              : Effect.succeed(background === "busy"),
          ),
          ensureThread: (value) =>
            bind({
              id:
                value.existingProviderThread?.id ??
                ProviderThreadId.make("provider-thread:active-handoff"),
              driver,
              providerInstanceId: selection.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: value.threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "synthetic-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) =>
            bind({ ...providerThread, providerSessionId: input.providerSessionId }),
          startTurn: Effect.fn("ActiveWorkspaceHandoff.startTurn")(function* (turn) {
            starts += 1;
            active = turn;
            const time = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`turn:${turn.runId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.runOrdinal,
                status: "running",
                startedAt: time,
                completedAt: null,
              },
            });
            if (starts === 1) yield* Deferred.succeed(started, undefined);
            else yield* terminal(turn, "completed");
          }),
          interruptTurn: (input) =>
            scenario === "handoff unresponsive"
              ? new Adapter.ProviderAdapterInterruptTimeoutError({
                  driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: input.providerTurnId,
                  timeoutMs: 1,
                })
              : noTerminal
                ? Effect.sync(() => {
                    interrupted = true;
                  })
                : active === undefined
                  ? Effect.void
                  : terminal(active, "interrupted"),
          steerTurn: unused,
          compactThread: unused,
          respondToRuntimeRequest: unused,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        } satisfies Adapter.ProviderAdapterSessionRuntime;
      }),
    });
    const fixtureConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Harness.makeReplayServerConfig("active-workspace-handoff-fixture").pipe(Effect.orDie),
    ).pipe(Layer.provide(NodeServices.layer));
    const actualConfigs: ServerConfig.ServerConfig["Service"][] = [];
    const constructLayer = (yield* Effect.promise(() =>
      vi.importActual<typeof Layer>("effect/Layer"),
    )).effect;
    const observeConfig = <I, S, E, R>(service: Context.Key<I, S>, build: Effect.Effect<S, E, R>) =>
      constructLayer(
        service,
        build.pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              if (service.key === ServerConfig.ServerConfig.key)
                actualConfigs.push(value as ServerConfig.ServerConfig["Service"]);
            }),
          ),
        ),
      );
    const configConstruction = vi
      .spyOn(Layer, "effect")
      .mockImplementation(observeConfig as typeof Layer.effect);
    const layer = Harness.layerWithRegistryAndServices(
      { name: "active-workspace-handoff" },
      Registry.layerFromAdapters([adapter]),
      {
        wrapEventSink: (sink) => ({
          ...sink,
          stream: (input) => {
            const stream = sink.stream(input);
            return interrupted && input?.threadId === threadId
              ? stream.pipe(Stream.onStart(Deferred.succeed(terminalWait, undefined)))
              : stream;
          },
        }),
        beforeEffectExecution: Effect.fn("ActiveWorkspaceHandoff.beforeEffectExecution")(
          function* (effect) {
            if (
              effect.request.type === "provider-turn.interrupt" &&
              scenario === "failure after planning"
            ) {
              yield* Deferred.succeed(handoffControlStarted, undefined);
              yield* Deferred.await(allowHandoffControl);
            }
            if (effect.request.type === "provider-session.detach")
              yield* Deferred.succeed(detachStarted, undefined);
          },
        ),
        onSessionDetached: () => Deferred.succeed(detached, undefined).pipe(Effect.asVoid),
      },
    );
    configConstruction.mockRestore();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sessions = yield* Sessions.ProviderSessionManagerV2;
      const executor = yield* Executor.ThreadCommandExecutor;
      if (scenario === "failure before planning" || scenario === "failure after planning") {
        const writeIfRunCurrent = sink.writeIfRunCurrent;
        // Once the failed runtime retires, the adapter no longer receives the
        // interrupt. Pause at the conditional failure write to hold the same race.
        const failureWrite = vi.spyOn(sink, "writeIfRunCurrent").mockImplementation((input) =>
          input.events.some(
            (event) => event.type === "run.updated" && event.payload.status === "failed",
          )
            ? Deferred.succeed(failureReached, undefined).pipe(
                Effect.andThen(Deferred.await(allowFailureFinalization)),
                Effect.andThen(() => writeIfRunCurrent(input)),
              )
            : writeIfRunCurrent(input),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => failureWrite.mockRestore()));
      }
      if (scenario === "failure after lease") {
        const get = sessions.get;
        const getSpy = vi
          .spyOn(sessions, "get")
          .mockImplementation((id, options) =>
            get(id, options).pipe(
              Effect.tap(() =>
                options?.controlScope === undefined
                  ? Effect.void
                  : Deferred.succeed(leaseAcquired, undefined).pipe(
                      Effect.andThen(Deferred.await(allowHandoffControl)),
                    ),
              ),
            ),
          );
        const projectFailure = (yield* Effect.promise(() =>
          vi.importActual<typeof Failure>("@t3tools/provider-core/server/failure"),
        )).makeProviderFailure;
        const failureSpy = vi.spyOn(Failure, "makeProviderFailure").mockImplementation((input) => {
          const result = projectFailure(input);
          // The manager projects this failure after recording ownership and
          // before release can wait on the captured handoff lease.
          if (
            injectedFailure !== undefined &&
            Cause.isCause(input.cause) &&
            Cause.squash(input.cause) === injectedFailure
          )
            Deferred.doneUnsafe(streamFailureObserved, Effect.void);
          return result;
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            getSpy.mockRestore();
            failureSpy.mockRestore();
          }),
        );
      }
      const sql = yield* SqlClient.SqlClient;
      if (scenario === "handoff unresponsive") {
        const settle = vi.spyOn(sessions, "settleHandoff");
        const executor = yield* Worker.OrchestrationEffectExecutorV2;
        const execute = executor.execute;
        const execution = vi.spyOn(executor, "execute").mockImplementation((effect, options) =>
          execute(effect, options).pipe(
            Effect.onExit((exit) =>
              effect.request.type !== "provider-turn.interrupt"
                ? Effect.void
                : Effect.gen(function* () {
                    assert.isTrue(Exit.isFailure(exit));
                    assert.equal(settle.mock.calls.length, 0);
                    const projection = yield* orchestrator
                      .getThreadProjection(threadId)
                      .pipe(Effect.orDie);
                    assert.equal(projection.runs[0]?.status, "running");
                    assert.equal(starts, 1);
                    yield* Deferred.succeed(unresponsiveFinished, undefined);
                  }),
            ),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            execution.mockRestore();
            settle.mockRestore();
          }),
        );
      }
      const threads = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.provide(
          ThreadManagement.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                Layer.succeed(Sessions.ProviderSessionManagerV2, sessions),
                Layer.succeed(Executor.ThreadCommandExecutor, executor),
                Layer.succeed(ServerSettings.ServerSettingsService, settings),
                Layer.mock(Legacy.LegacyV1ThreadImporter)({}),
                Receipts.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              ),
            ),
          ),
        ),
      );
      const waitFor = Effect.fn("ActiveWorkspaceHandoff.waitFor")(function* (
        predicate: (value: OrchestrationV2ThreadProjection) => boolean,
      ) {
        const read = orchestrator.getThreadSnapshot(threadId);
        const current = yield* read;
        if (predicate(current.projection)) return current.projection;
        return yield* sink.stream({ threadId, afterSequence: current.snapshotSequence }).pipe(
          Stream.scanEffect(
            () => current,
            (snapshot, { sequence }) =>
              sequence <= snapshot.snapshotSequence ? Effect.succeed(snapshot) : read,
          ),
          Stream.map(({ projection }) => projection),
          Stream.filter(predicate),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId,
        title: "Active handoff",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start"),
        threadId,
        messageId: MessageId.make("initial"),
        text: "initial",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Deferred.await(started);
      const running = yield* waitFor(
        (p) =>
          p.runs[0]?.status === "running" && p.providerTurns.some((t) => t.status === "running"),
      );
      const initialRun = running.runs[0]!;
      if (scenario === "settlement identity guards") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queue-identity-control"),
          threadId,
          messageId: MessageId.make("identity-control"),
          text: "queued identity control",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const projection = yield* Projection.ProjectionStoreV2;
        const context = yield* projection.getRunningTurnContext(threadId);
        assert.equal(context.run?.id, initialRun.id);
        assert.equal(context.run?.activeAttemptId, context.providerTurn?.runAttemptId);
        assert.equal(context.providerTurn?.providerThreadId, context.providerThread?.id);
        const runtime = Option.getOrThrow(
          yield* sessions.get(context.providerThread!.providerSessionId!, { touchActivity: false }),
        );
        let settlements = 0;
        const input = {
          runtime,
          threadId,
          providerThreadId: context.providerThread!.id,
          providerTurnId: context.providerTurn!.id,
          settle: Effect.sync(() => {
            settlements += 1;
          }),
        };
        const settleHandoff = sessions.settleHandoff!;
        yield* settleHandoff({ ...input, runtime: { ...runtime } });
        yield* settleHandoff({
          ...input,
          providerThreadId: ProviderThreadId.make("different-provider-thread"),
        });
        yield* settleHandoff({
          ...input,
          providerTurnId: ProviderTurnId.make("different-provider-turn"),
        });
        assert.equal(settlements, 0);
        const getContext = projection.getRunningTurnContext;
        const mismatch = vi.spyOn(projection, "getRunningTurnContext").mockImplementation((id) =>
          getContext(id).pipe(
            Effect.map((value) => ({
              ...value,
              run:
                value.run === undefined
                  ? undefined
                  : { ...value.run, activeAttemptId: RunAttemptId.make("different-attempt") },
            })),
          ),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => mismatch.mockRestore()));
        yield* settleHandoff(input);
        assert.equal(settlements, 0);
        mismatch.mockRestore();
        yield* settleHandoff(input);
        assert.equal(settlements, 1);
        const unchanged = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(unchanged.runs.find((run) => run.id === initialRun.id)?.status, "running");
        assert.equal(
          unchanged.runs.find((run) => run.userMessageId === "identity-control")?.status,
          "queued",
        );
        assert.equal(starts, 1);
        return;
      }
      if (scenario === "unexpected failure") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId,
          messageId: MessageId.make("continuation"),
          text: "continue",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const events = yield* Queue.take(failures);
        yield* Queue.fail(
          events,
          new Adapter.ProviderAdapterEventStreamError({
            driver,
            providerSessionId: running.providerThreads[0]!.providerSessionId!,
            cause: "Synthetic unexpected stream failure",
          }),
        );
        const held = yield* waitFor((p) => p.runs.some((r) => r.queueHeld));
        assert.equal(held.runs.find((r) => r.id === initialRun.id)?.status, "failed");
        assert.isTrue(held.runs.find((r) => r.userMessageId === "continuation")?.queueHeld);
        assert.equal(starts, 1);
        return;
      }
      const failStream = Effect.fn("ActiveWorkspaceHandoff.failStream")(function* () {
        const events = yield* Queue.take(failures);
        yield* Queue.fail(
          events,
          new Adapter.ProviderAdapterEventStreamError({
            driver,
            providerSessionId: running.providerThreads[0]!.providerSessionId!,
            cause: "Synthetic overlapping stream failure",
          }),
        );
        yield* Deferred.await(failureReached);
        assert.isFalse(yield* sessions.isLive(running.providerThreads[0]!.providerSessionId!));
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
          "running",
        );
      });
      if (scenario === "failure before planning") yield* failStream();
      assert.equal(actualConfigs.length, 1);
      assert.equal(actualConfigs[0]!.cwd, process.cwd());
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const relativeBaseDir = path.relative(
        yield* fs.realPath(NodeOS.tmpdir()),
        yield* fs.realPath(actualConfigs[0]!.baseDir),
      );
      assert.isTrue(
        relativeBaseDir !== "" &&
          relativeBaseDir !== ".." &&
          !relativeBaseDir.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeBaseDir),
      );
      const cfg = Context.get(yield* Layer.build(fixtureConfig), ServerConfig.ServerConfig);
      assert.notEqual(cfg.baseDir, actualConfigs[0]!.baseDir);
      const journal = yield* Delegation.handoffJournal(sql, {
        revision: 1,
        members: [threadId],
        threadId,
        requestId,
        request: request(automatic),
        commit: "synthetic-commit",
        baseRef: "main",
        startedFromOrigin: false,
        phase: "checkout_created",
        path: cfg.baseDir,
        setup: null,
        result: null,
      });
      const worktree = yield* Worktree.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ThreadManagement.ThreadManagementService, threads),
            layerNoTaskFolders,
            Layer.succeed(ServerSettings.ServerSettingsService, settings),
            Layer.mock(Projects.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Synthetic",
                  workspaceRoot: cfg.baseDir,
                  repositoryIdentity: null,
                  faviconPath: null,
                  defaultModelSelection: selection,
                  defaultThreadEnvMode: null,
                  scripts: [],
                  createdAt: "2026-11-12T00:00:00Z",
                  updatedAt: "2026-11-12T00:00:00Z",
                  deletedAt: null,
                }),
            }),
            Layer.mock(Conversation.ConversationPolicy)({
              ownsPath: (path) => path === cfg.baseDir,
              registerTurnAttachment: () => Effect.void,
              lookup: () => Effect.succeed(null),
              readHandoff: journal.readHandoff,
              updateHandoff: journal.updateHandoff,
              markAttached: () => Effect.void,
              dispose: () => Effect.succeed(null),
            }),
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(Setup.ProjectSetupScriptRunner)({}),
            Layer.mock(VcsStatus.VcsStatusBroadcaster)({}),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const attach = () =>
        worktree.handoff(
          {
            environmentId: EnvironmentId.make("synthetic"),
            issuedAt: 0,
            requestNamespace: "handoff-test",
            capabilities: new Set(["worktree"]),
            client: undefined,
            thread: {
              threadId,
              providerInstanceId: selection.instanceId,
              providerSessionId: running.providerThreads[0]!.providerSessionId!,
            },
          },
          automatic ? handoffInput : legacyHandoffInput,
          automatic ? initialRun.id : null,
        );
      if (scenario === "handoff after background work") {
        const command = CommandId.make(
          `conversation-handoff:${encodeURIComponent(threadId)}:${encodeURIComponent(requestId)}:bind:${encodeURIComponent(threadId)}`,
        );
        for (const state of ["busy", "unavailable"] as const) {
          background = state;
          const refused = yield* attach().pipe(Effect.flip);
          assert.equal(refused.code, "handoff_in_progress");
          assert.include(
            refused.message,
            state === "busy" ? "running background work" : "could not confirm",
          );
          assert.include(refused.message, "same clientRequestId");
          assert.include(
            refused.message,
            `Blocked by session ${running.providerThreads[0]!.providerSessionId!} (claudeAgent)`,
          );
          assert.equal((yield* journal.readHandoff()).phase, "checkout_created");
          assert.isTrue(Option.isNone(yield* threads.getCommandReceipt(command)));
          assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "running");
          assert.isTrue(yield* sessions.isLive(running.providerThreads[0]!.providerSessionId!));
        }
        background = "idle";
      }
      const result = yield* attach();
      assert.equal(result.continuation.status, "scheduled");
      assert.equal((yield* journal.readHandoff()).phase, "done");
      if (scenario === "handoff unresponsive") {
        yield* Deferred.await(unresponsiveFinished);
        return;
      }
      if (scenario === "failure after lease") {
        yield* Deferred.await(leaseAcquired);
        const events = yield* Queue.take(failures);
        injectedFailure = new Adapter.ProviderAdapterEventStreamError({
          driver,
          providerSessionId: running.providerThreads[0]!.providerSessionId!,
          cause: "Synthetic post-lease stream failure",
        });
        yield* Queue.fail(events, injectedFailure);
        yield* Deferred.await(streamFailureObserved);
        assert.isTrue(yield* sessions.isLive(running.providerThreads[0]!.providerSessionId!));
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
          "running",
        );
        yield* Deferred.succeed(allowHandoffControl, undefined);
      }
      if (noTerminal) {
        // Let the real interrupt reach its terminal-event subscription before expiring its deadline.
        yield* Deferred.await(terminalWait);
        yield* TestClock.adjust("2 seconds");
      }
      if (scenario === "failure after planning") {
        yield* Deferred.await(handoffControlStarted);
        yield* failStream();
        yield* Deferred.succeed(allowHandoffControl, undefined);
      }
      if (scenario.startsWith("failure ")) {
        if (scenario === "failure after planning") yield* Deferred.await(detachStarted);
        yield* Deferred.succeed(allowFailureFinalization, undefined);
        if (scenario === "failure after planning") yield* Deferred.await(detached);
        else if (scenario !== "failure after lease") yield* Deferred.await(runtimeClosed);
        const finalized = yield* waitFor((p) =>
          p.runs.some(
            (r) =>
              r.id === initialRun.id && ["failed", "interrupted", "completed"].includes(r.status),
          ),
        );
        assert.equal(finalized.runs.find((r) => r.id === initialRun.id)?.status, "failed");
        const held = yield* waitFor((p) => p.runs.some((r) => r.queueHeld));
        const continuation = held.runs.find((r) => r.id !== initialRun.id)!;
        assert.equal(continuation.status, "queued");
        assert.isTrue(continuation.queueHeld);
        const holds = yield* sql<{
          reason: string;
        }>`SELECT reason FROM jones_queue_holds WHERE run_id = ${continuation.id}`;
        assert.equal(holds[0]?.reason, "provider_failure");
        assert.equal(starts, 1);
        return;
      }
      yield* Deferred.await(detached);
      const ended = yield* waitFor((p) =>
        p.runs.some(
          (r) =>
            r.id === initialRun.id && ["failed", "interrupted", "completed"].includes(r.status),
        ),
      );
      assert.equal(
        ended.runs.find((r) => r.id === initialRun.id)?.status,
        automatic ? "completed" : "interrupted",
      );
      const complete = yield* waitFor(
        (p) =>
          p.runs.length === 2 &&
          p.runs.every((r) => ["failed", "interrupted", "completed"].includes(r.status)),
      );
      if (automatic) {
        assert.isFalse(complete.turnItems.some((item) => item.type === "run_interrupt_request"));
        const notices = complete.messages.filter(
          ({ notification }) => notification?.source.kind === "system",
        );
        assert.lengthOf(notices, 1);
        assert.equal(notices[0]?.notification?.sourceRunId, initialRun.id);
        assert.equal(complete.runs[1]?.userMessageId, notices[0]?.id);
        assert.include(result.note, "scheduled");
        assert.deepEqual(yield* attach(), result);
      }
      assert.equal(starts, 2);
      assert.isFalse(complete.runs.some((r) => r.queueHeld));
      assert.equal(complete.runs[1]?.status, "completed");
      assert.isFalse(
        complete.turnItems.some((item) => item.type === "error" && item.status === "failed"),
      );
    }).pipe(Effect.provide(Layer.merge(layer, NodeServices.layer)), quiet, (test) =>
      noTerminal ? Effect.provide(test, TestClock.layer()) : test,
    );
  }).pipe(Effect.scoped),
);

// Attaching a worktree ends the calling run. The tasks that run delegated keep working, so
// their results must still reach the thread. Only an owner's Stop gives them up.

/** Runs the one wake the tasks are owed and checks nothing else follows it. */
const expectOneWake = Effect.fn("ActiveWorkspaceHandoff.expectOneWake")(function* (
  fixture: Delegation.Fixture,
  taskId: NodeId,
  earlierWakes: ReadonlyArray<RunId> = [],
) {
  assert.notEqual(
    Delegation.delivery(yield* fixture.waitFor("the thread", () => true), taskId),
    "disposed",
    "the attach discarded the result",
  );
  const nextWake = (p: OrchestrationV2ThreadProjection) =>
    Delegation.wakeRuns(p).find(({ id }) => !earlierWakes.includes(id));
  const woken = yield* fixture.waitFor("the wake's turn", (p) => {
    const run = nextWake(p);
    return run !== undefined && fixture.runWithTurn(run.id)(p);
  });
  const wake = nextWake(woken)!;
  yield* fixture.provider.complete(Delegation.parentId);
  const settled = yield* fixture.waitFor(
    "the wake to settle its result",
    (p) =>
      p.runs.find(({ id }) => id === wake.id)?.status === "completed" &&
      Delegation.delivery(p, taskId) === "delivered",
  );
  assert.deepEqual(
    Delegation.wakeRuns(settled).map(({ id }) => id),
    [...earlierWakes, wake.id],
  );
  assert.isTrue(settled.runs.every(({ status }) => Delegation.isEnded(status)));
});

const scenario: typeof Delegation.scenario = (test, unreadSteer) =>
  quiet(Delegation.scenario(test, unreadSteer));

const restartScenario: typeof Delegation.restartScenario = (before, after) =>
  quiet(Delegation.restartScenario(before, after));

describe.concurrent("delegated active workspace handoff", () => {
  it.live.each(["bound", "setup_issued", "continuation_issued", "done"] as const)(
    "a lost journal write before %s replays one bind and resume even from a different run",
    (phase) =>
      scenario((f) =>
        Effect.gen(function* () {
          f.failOnceBefore(phase);
          const failed = yield* f.attach().pipe(Effect.flip);
          assert.include(failed.message, "Unable to record handoff progress");
          const retry = yield* f.attach(Effect.void, RunId.make("run:retry"));
          assert.equal(retry.continuation.status, "scheduled");
          yield* f.finishFollowUp;
          assert.deepEqual(yield* f.attach(Effect.void, RunId.make("run:later")), retry);
          // The caller may finish before the retry. Recovery then records that setup never ran.
          assert.equal(f.setupCount(), retry.setupScript.status === "failed" ? 0 : 1);
          const finished = yield* f.waitFor("the settled handoff", () => true);
          assert.deepEqual(
            finished.runs.map((run) => run.status),
            ["completed", "completed"],
          );
          assert.equal(
            finished.messages.find(({ id }) => id === finished.runs[1]!.userMessageId)?.notification
              ?.sourceRunId,
            finished.runs[0]!.id,
          );
        }),
      ),
  );

  it.live.each(["start", "write"] as const)(
    "a setup %s failure warns the resumed agent once",
    (where) =>
      scenario((f) =>
        Effect.gen(function* () {
          f.failSetup(where);
          const result = yield* f.attach();
          assert.equal(result.setupScript.status, "failed");
          assert.equal(result.continuation.status, "scheduled");
          assert.include(result.note, where === "start" ? "setup failed" : "setup is unconfirmed");
          const run = Delegation.followUpRun(yield* f.followUpRunning)!;
          const prompt = f.provider.prompts.get(run.id)!;
          assert.include(prompt, where === "start" ? "setup failed" : "setup is unconfirmed");
          assert.include(prompt, "Check the checkout");
          yield* f.finishFollowUp;
          assert.deepEqual(yield* f.attach(), result);
          assert.equal(f.setupCount(), 1);
          assert.lengthOf((yield* f.waitFor("finished", () => true)).runs, 2);
        }),
      ),
  );

  it.live.each(["bound", "setup_issued", "setup_done", "continuation_issued"] as const)(
    "queue recovery after a crash before %s releases the committed resume once",
    (phase) =>
      restartScenario(
        (f) =>
          Effect.gen(function* () {
            f.failOnceBefore(phase);
            const failed = yield* f.attach().pipe(Effect.flip);
            assert.include(failed.message, "Unable to record handoff progress");
            const cut = yield* f.waitFor(
              "caller completion",
              (p) => p.runs[0]?.status === "completed",
            );
            assert.equal(Delegation.followUpRun(cut)?.status, "queued");
            assert.equal(f.setupCount(), phase === "bound" || phase === "setup_issued" ? 0 : 1);
          }),
        (f) =>
          Effect.gen(function* () {
            const run = Delegation.followUpRun(yield* f.followUpRunning)!;
            const prompt = f.provider.prompts.get(run.id)!;
            if (phase === "continuation_issued") assert.notInclude(prompt, "Check the checkout");
            else {
              assert.include(
                prompt,
                phase === "setup_done" ? "setup is unconfirmed" : "setup did not run",
              );
              assert.include(prompt, "Check the checkout");
            }
            yield* f.finishFollowUp;
            yield* f.advanceQueue;
            const receipt = yield* f.attach(Effect.void, RunId.make("run:retry"));
            assert.equal(receipt.continuation.status, "scheduled");
            assert.equal(
              receipt.setupScript.status,
              phase === "continuation_issued" ? "no-script" : "failed",
            );
            assert.equal(f.setupCount(), 0);
            assert.lengthOf((yield* f.waitFor("finished", () => true)).runs, 2);
          }),
      ),
  );

  it.live("startup leaves a stopped handoff cancelled even with an unfinished setup journal", () =>
    restartScenario(
      (f) =>
        Effect.gen(function* () {
          f.failOnceBefore("setup_done");
          yield* f.attach().pipe(Effect.flip);
          yield* f.stop;
          yield* f.waitFor("stopped caller", (p) => Delegation.isEnded(p.runs[0]!.status));
        }),
      (f) =>
        Effect.gen(function* () {
          yield* f.advanceQueue;
          const snapshot = yield* f.waitFor("after restart", () => true);
          assert.equal(Delegation.followUpRun(snapshot)?.status, "cancelled");
          assert.equal(f.provider.prompts.size, 0);
          assert.equal(f.setupCount(), 0);
        }),
    ),
  );

  it.live("a failed setup releases the resume, later message and delegated result in turn", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("waiting");
        f.failSetup("write");
        yield* f.attach(
          Effect.gen(function* () {
            yield* f.queueLater;
            yield* f.waitFor("caller completion", (p) => p.runs[0]?.status === "completed");
            yield* f.advanceQueue;
            const queued = yield* f.waitFor("both queued", () => true);
            assert.deepEqual(
              queued.runs.map((run) => run.status),
              ["completed", "queued", "queued"],
            );
          }).pipe(Effect.orDie),
        );
        yield* f.finishFollowUp;
        yield* f.waitFor("later message", (p) =>
          p.runs.some((run) => run.userMessageId === "later" && f.runWithTurn(run.id)(p)),
        );
        yield* f.provider.complete(Delegation.parentId);
        yield* child.finish;
        yield* expectOneWake(f, child.taskId);
      }),
    ),
  );

  it.live("Stop during an unconfirmed setup cancels the automatic resume", () =>
    scenario((f) =>
      Effect.gen(function* () {
        f.failSetup("write");
        const receipt = yield* f.attach(f.stop);
        assert.equal(receipt.setupScript.status, "failed");
        yield* f.advanceQueue;
        const run = Delegation.followUpRun(
          yield* f.waitFor("cancelled", (p) => Delegation.followUpRun(p)?.status === "cancelled"),
        )!;
        assert.isNull(run.startedAt);
      }),
    ),
  );

  it.live("a queued handoff waits for setup even when the caller has already completed", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const duringSetup = Effect.gen(function* () {
          yield* f.waitFor("caller completion", (p) => p.runs[0]?.status === "completed");
          yield* f.advanceQueue;
          const queued = yield* f.waitFor("the queued resume", () => true);
          assert.equal(Delegation.followUpRun(queued)?.status, "queued");
        }).pipe(Effect.orDie);
        const result = yield* f.attach(duringSetup);
        assert.deepEqual(result.continuation, { status: "scheduled", delivery: "queued" });
        yield* f.finishFollowUp;
      }),
    ),
  );

  it.live.each(["always", "settled_only"] as const)(
    "a local child that finishes after the attach wakes its parent once: %s",
    (completionWake) =>
      scenario((f) =>
        Effect.gen(function* () {
          const child = yield* f.delegate("late", completionWake);
          yield* f.attach();
          yield* f.finishFollowUp;
          yield* child.finish;
          yield* expectOneWake(f, child.taskId);
        }),
      ),
  );

  it.live("a remote child that finishes after the attach wakes its parent once", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegateRemotely();
        yield* f.attach();
        yield* f.finishFollowUp;
        yield* child.finish;
        yield* expectOneWake(f, child.taskId);
      }),
    ),
  );

  it.live("a result the caller had not read before the attach still wakes the parent once", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("early");
        yield* child.finish;
        yield* f.waitFor("the result to be queued on the caller", (p) =>
          p.turnItems.some(({ type, status }) => type === "notification" && status === "pending"),
        );
        yield* f.attach();
        yield* f.finishFollowUp;
        yield* expectOneWake(f, child.taskId);
      }),
    ),
  );

  it.live("a wake that attaches a worktree keeps the results its siblings still owe", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const first = yield* f.delegate("first");
        const second = yield* f.delegate("second");
        yield* f.provider.complete(Delegation.parentId);
        yield* f.waitFor("the caller to end", (p) => Delegation.isEnded(p.runs[0]!.status));
        yield* first.finish;
        const woken = yield* f.waitFor("the first wake's turn", (p) => {
          const run = Delegation.wakeRuns(p)[0];
          return run !== undefined && f.runWithTurn(run.id)(p);
        });
        yield* f.attach(Effect.void, Delegation.wakeRuns(woken)[0]!.id);
        yield* f.finishFollowUp;
        yield* second.finish;
        yield* expectOneWake(f, second.taskId, [Delegation.wakeRuns(woken)[0]!.id]);
      }),
    ),
  );

  it.live.each(["declined", "never picked up"] as const)(
    "a result being steered into the caller survives the attach, and the queue goes on: %s",
    (unreadSteer) =>
      scenario(
        (f) =>
          Effect.gen(function* () {
            const child = yield* f.delegate("mid-steer");
            yield* child.finish;
            yield* f.provider.steerOffered;
            yield* f.attach(f.provider.declineSteer);
            // The result and the follow-up each get one turn.
            const ended = new Set<RunId>();
            for (const label of ["the first turn after the attach", "the second turn"]) {
              const next = (p: OrchestrationV2ThreadProjection) =>
                p.runs.slice(1).find(({ id }) => !ended.has(id) && f.runWithTurn(id)(p));
              const run = next(yield* f.waitFor(label, (p) => next(p) !== undefined))!;
              ended.add(run.id);
              yield* f.provider.complete(Delegation.parentId);
              yield* f.waitFor(
                `${label} to end`,
                (p) => p.runs.find(({ id }) => id === run.id)?.status === "completed",
              );
            }
            const settled = yield* f.waitFor(
              "the result to be delivered",
              (p) => Delegation.delivery(p, child.taskId) === "delivered",
            );
            assert.lengthOf(Delegation.wakeRuns(settled), 1);
            assert.equal(Delegation.followUpRun(settled)?.status, "completed");
            assert.isTrue(settled.runs.every(({ status }) => Delegation.isEnded(status)));
          }),
        unreadSteer,
      ),
  );

  it.live.each([
    { unreadSteer: "declined", moment: "before the attach" },
    { unreadSteer: "declined", moment: "after the attach" },
    { unreadSteer: "never picked up", moment: "before the attach" },
    { unreadSteer: "never picked up", moment: "after the attach" },
  ] as const)(
    "an owner's Stop discards a result being steered into the caller: $unreadSteer, $moment",
    ({ unreadSteer, moment }) =>
      scenario(
        (f) =>
          Effect.gen(function* () {
            const child = yield* f.delegate("stopped-mid-steer");
            yield* child.finish;
            yield* f.provider.steerOffered;
            const stop = f.stop.pipe(Effect.andThen(f.provider.declineSteer));
            if (moment === "after the attach") yield* f.attach(stop);
            else yield* stop;
            const stopped = yield* f.waitFor(
              "the result to be discarded",
              (p) =>
                p.runs.every(({ status }) => Delegation.isEnded(status)) &&
                Delegation.delivery(p, child.taskId) === "disposed",
            );
            assert.equal(stopped.runs[0]!.delegatedCompletion?.disposition, "stopped");
            assert.lengthOf(stopped.runs, moment === "before the attach" ? 1 : 2);
            if (moment === "after the attach")
              assert.equal(Delegation.followUpRun(stopped)?.status, "cancelled");
          }),
        unreadSteer,
      ),
  );

  /** The stopped thread stays quiet when a child that outran its own Stop reports. */
  const expectDiscarded = Effect.fn("ActiveWorkspaceHandoff.expectDiscarded")(function* (
    fixture: Delegation.Fixture,
    child: Effect.Success<ReturnType<Delegation.Fixture["delegate"]>>,
    runCount: number,
  ) {
    yield* fixture.waitFor("every run to end", (p) =>
      p.runs.every(({ status }) => Delegation.isEnded(status)),
    );
    yield* child.finish;
    const stopped = yield* fixture.waitFor("the child's result", (p) =>
      Delegation.isEnded(p.subagents[0]!.status),
    );
    assert.equal(Delegation.delivery(stopped, child.taskId), "disposed");
    assert.equal(stopped.runs[0]!.delegatedCompletion?.disposition, "stopped");
    assert.lengthOf(stopped.runs, runCount);
    return stopped;
  });

  it.live("an owner's Stop still discards the results", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("stopped");
        yield* f.stop;
        yield* expectDiscarded(f, child, 1);
      }),
    ),
  );

  it.live("an owner's Stop after the attach discards the results", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("stopped-later");
        yield* f.attach();
        yield* f.followUpRunning;
        yield* f.stop;
        yield* expectDiscarded(f, child, 2);
      }),
    ),
  );

  it.live.each(["caller still ending", "caller ended"] as const)(
    "an owner's Stop between the attach and its follow-up cancels the follow-up: %s",
    (moment) =>
      scenario((f) =>
        Effect.gen(function* () {
          const child = yield* f.delegate("abandoned");
          const callerEnded = f.waitFor("the caller to end", (p) =>
            Delegation.isEnded(p.runs[0]!.status),
          );
          const result = yield* f.attach(
            moment === "caller ended"
              ? callerEnded.pipe(Effect.orDie, Effect.andThen(f.stop))
              : f.stop,
          );
          assert.deepEqual(result.continuation, { status: "scheduled", delivery: "queued" });
          const cancelled = Delegation.followUpRun(yield* expectDiscarded(f, child, 2));
          assert.equal(cancelled?.status, "cancelled");
          assert.isNull(cancelled?.startedAt);
        }),
      ),
  );

  it.live("an interrupt of the caller during setup cancels only its automatic resume", () =>
    scenario((f) =>
      Effect.gen(function* () {
        yield* f.attach(f.interrupt);
        const projection = yield* f.waitFor(
          "cancelled resume",
          (p) => Delegation.followUpRun(p)?.status === "cancelled",
        );
        assert.isNull(Delegation.followUpRun(projection)?.startedAt);
      }),
    ),
  );

  it.live("an owner's Stop just before the attach cancels the follow-up and the results", () =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("stopped-first");
        yield* f.stop;
        const result = yield* f.attach();
        assert.equal(result.continuation.status, "skipped");
        const stopped = yield* expectDiscarded(f, child, 1);
        assert.isUndefined(Delegation.followUpRun(stopped));
        assert.isFalse(
          stopped.turnItems.some(
            (item) =>
              item.type === "run_interrupt_request" && item.message === "Workspace changed.",
          ),
        );
      }),
    ),
  );

  /** A server restart cut a child's run short; its parent's run holds the given interrupt. */
  const parentStopped = (request: Partial<OrchestrationV2TurnItem>) => {
    const parentId = ThreadId.make("thread:parent");
    const taskId = NodeId.make("task:child");
    const parentRunId = RunId.make("run:parent");
    return restartStopRequested(
      <K extends Projection.ProjectionRecordField>(threadId: ThreadId) =>
        Effect.succeed({
          turnItems:
            threadId === parentId
              ? [
                  {
                    type: "run_interrupt_request",
                    status: "completed",
                    runId: parentRunId,
                    ...request,
                  },
                ]
              : [],
          subagents: [{ id: taskId, runId: parentRunId, result: null, status: "running" }],
        } as unknown as Projection.ProjectionRecords<K>),
      {
        id: ThreadId.make("thread:child"),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        forkedFrom: { type: "node", nodeId: taskId },
      },
      { id: RunId.make("run:child") },
    );
  };

  it.effect("a child still resumes after a restart when its parent only attached a worktree", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* parentStopped({ message: WORKSPACE_CHANGED_REASON }));
      assert.isTrue(yield* parentStopped({ message: "Stopped by user." }));
      assert.isTrue(
        yield* parentStopped({
          message: WORKSPACE_CHANGED_REASON,
          stoppedBy: { threadId: ThreadId.make("thread:other"), title: "Other" },
        } as Partial<OrchestrationV2TurnItem>),
      );
    }),
  );
});
