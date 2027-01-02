// Jones coverage from the Jones version of orchestration-v2/ThreadStop.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
import {
  readStopAfterRemoteReservation,
  recoveryStartParentAllowed,
  scopedTaskStartAllowed,
} from "../provider/RecoveryStartParentStop.ts";
import { makeCancellationStore } from "../mcp/userResponseRequest/CancellationStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import {
  makeTaskStopStore,
  readStopFailoverContinuations,
  ScopedTaskStop,
  TASK_OWNED_STOP_RECEIPT,
} from "../remoteDelegation/StopScope.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { limitRecoveryCommand } from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  delegatedTaskResultRun,
  linkedDelegatedRuns,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
const sharedFixtureState = vi.hoisted(() => ({
  scratchWorkspaces: new Set<string>(),
  supportContext: undefined as
    | Context.Context<Layer.Success<typeof ProviderTurnStartFixtures.layer>>
    | undefined,
  psLstart: undefined as string | undefined,
  cwdGitRevParse: new Map<string, string | Buffer>(),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Share the read-only isolated support services across stop tests while keeping BackgroundCompactionService fresh per test.
vi.mock("../../../testkit/ProviderTurnStartFixtures.ts", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, BackgroundCompactionMod] = await Promise.all([
    importOriginal<typeof import("../../../testkit/ProviderTurnStartFixtures.ts")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("../../orchestration-v2/BackgroundCompactionService.ts"),
  ]);
  const layer = LayerMod.unwrap(
    EffectMod.sync(() =>
      sharedFixtureState.supportContext === undefined
        ? actual.layer
        : LayerMod.mergeAll(
            LayerMod.succeedContext(sharedFixtureState.supportContext as never),
            BackgroundCompactionMod.layer,
          ),
    ),
  );
  return { ...actual, layer };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Cache process-constant `/bin/ps` lstart and `git -C <cwd> rev-parse`, and short-circuit `git` probes against known non-git scratch dirs.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((
    file: string,
    argsOrOptions?: unknown,
    optionsOrCallback?: unknown,
    maybeCallback?: unknown,
  ) => {
    const args = Array.isArray(argsOrOptions) ? (argsOrOptions as readonly string[]) : undefined;
    const callback =
      typeof maybeCallback === "function"
        ? maybeCallback
        : typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : typeof argsOrOptions === "function"
            ? argsOrOptions
            : undefined;
    if (
      callback !== undefined &&
      file === "/bin/ps" &&
      args?.length === 4 &&
      args[0] === "-p" &&
      args[1] === String(process.pid) &&
      args[2] === "-o" &&
      args[3] === "lstart="
    ) {
      if (sharedFixtureState.psLstart !== undefined) {
        queueMicrotask(() => callback(null, sharedFixtureState.psLstart, ""));
        return undefined as never;
      }
      const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
        if (!error && typeof stdout === "string" && stdout.trim()) {
          sharedFixtureState.psLstart = stdout;
        }
        callback(error, stdout, stderr);
      };
      if (typeof maybeCallback === "function") {
        return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
      }
      return actual.execFile(file, args, wrapped as never);
    }
    if (callback !== undefined && file === "git" && args !== undefined) {
      const cIndex = args.indexOf("-C");
      const cwd = cIndex >= 0 ? args[cIndex + 1] : undefined;
      if (cwd !== undefined && sharedFixtureState.scratchWorkspaces.has(cwd)) {
        const error = Object.assign(new Error("fatal: not a git repository"), { code: 128 });
        queueMicrotask(() =>
          callback(error, Buffer.alloc(0), Buffer.from("fatal: not a git repository\n")),
        );
        return undefined as never;
      }
      const revParseIndex = args.indexOf("rev-parse");
      if (cwd === process.cwd() && revParseIndex >= 0) {
        const options =
          typeof maybeCallback === "function" &&
          typeof optionsOrCallback === "object" &&
          optionsOrCallback !== null
            ? (optionsOrCallback as { readonly encoding?: unknown })
            : undefined;
        const encodingKey = options?.encoding === undefined ? "" : String(options.encoding);
        const key = `${cwd}\0${args.slice(revParseIndex).join("\0")}\0${encodingKey}`;
        const cached = sharedFixtureState.cwdGitRevParse.get(key);
        if (cached !== undefined) {
          queueMicrotask(() =>
            callback(
              null,
              Buffer.isBuffer(cached) ? Buffer.from(cached) : cached,
              Buffer.isBuffer(cached) ? Buffer.alloc(0) : "",
            ),
          );
          return undefined as never;
        }
        const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
          if (!error && (typeof stdout === "string" || Buffer.isBuffer(stdout))) {
            const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
            if (text.trim()) {
              sharedFixtureState.cwdGitRevParse.set(
                key,
                Buffer.isBuffer(stdout) ? Buffer.from(stdout) : stdout,
              );
            }
          }
          callback(error, stdout, stderr);
        };
        if (typeof maybeCallback === "function") {
          return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
        }
        return actual.execFile(file, args, wrapped as never);
      }
    }
    return actual.execFile(
      file as never,
      argsOrOptions as never,
      optionsOrCallback as never,
      maybeCallback as never,
    );
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

beforeAll(() =>
  Effect.gen(function* () {
    const { scratchWorkspaces } = sharedFixtureState;
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("ThreadStop.scratchWorkspace")(function* (name: string) {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-thread-stop-${name}-` });
      scratchWorkspaces.add(dir);
      yield* Effect.addFinalizer(() => Effect.sync(() => scratchWorkspaces.delete(dir)));
      return dir;
    }, Effect.provide(NodeServices.layer));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.psLstart = undefined;
        sharedFixtureState.cwdGitRevParse.clear();
      }),
    );
    const originalMakeVcsDriver = GitVcsDriver.makeVcsDriver;
    const vcsSpy = vi.spyOn(GitVcsDriver, "makeVcsDriver", "get").mockReturnValue(
      originalMakeVcsDriver.pipe(
        Effect.map((driver) => ({
          ...driver,
          detectRepository: (cwd) =>
            scratchWorkspaces.has(cwd) ? Effect.succeed(null) : driver.detectRepository(cwd),
        })),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => vcsSpy.mockRestore()));
    // Warm up and verify the process migration template before concurrent tests start.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    sharedFixtureState.supportContext = yield* Layer.build(ProviderTurnStartFixtures.layer);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.supportContext = undefined;
      }),
    );
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : original(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }),
);

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeLayerTest = (provider = adapter) =>
  ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-stop" },
          ProviderAdapterRegistry.layerFromAdapters([provider]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Logger.CurrentLoggers, new Set()),
        Layer.succeed(References.MinimumLogLevel, "None"),
        Layer.succeed(References.TracerEnabled, false),
      ),
    ),
  );

const layerTest = makeLayerTest();

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

describe.concurrent("ThreadStop", () => {
  it.effect.each(["unclaimed start", "claimed start", "manual restart"] as const)(
    "task Stop settles only with evidence for the original attempt after %s",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make(`thread:owned-stop:${scenario}`);
        yield* createWatchingThread(threadId, 31);
        yield* send(threadId, "original", "start_immediately");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[0]!;
        const attempt = projection.attempts[0]!;
        const now = yield* DateTime.now;
        const turn = {
          id: ProviderTurnId.make(`turn:owned-stop:${scenario}`),
          providerThreadId: attempt.providerThreadId,
          runAttemptId: attempt.id,
          nodeId: attempt.rootNodeId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        };
        const apply = (
          id: string,
          event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt" | "threadId">,
        ) =>
          projections.apply({
            ...event,
            id: EventId.make(`event:${threadId}:${id}`),
            threadId,
            runId: run.id,
            occurredAt: now,
          } as OrchestrationV2DomainEvent);
        const replacement = RunAttemptId.make(`attempt:${threadId}:manual`);
        if (scenario === "manual restart") {
          yield* apply("original-turn", { type: "provider-turn.updated", payload: turn });
          yield* apply("replacement", {
            type: "run-attempt.created",
            payload: {
              ...attempt,
              id: replacement,
              reason: "steering_restart",
              attemptOrdinal: attempt.attemptOrdinal + 1,
            },
          });
          yield* apply("replacement-active", {
            type: "run.updated",
            payload: { ...run, activeAttemptId: replacement },
          });
        }
        const commandId = CommandId.make(`command:${threadId}:stop`);
        if (scenario === "claimed start") {
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running',
          attempt_count = 1, lease_owner = 'fixture'
          WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'`;
        }
        const stop = orchestrator.dispatch({ type: "thread.stop", threadId, commandId }).pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: run.id,
            verify: () => Effect.succeed(true),
          }),
        );
        const receipt = yield* stop;
        const confirmed = makeTaskStopStore(sql).confirmed(threadId, commandId);
        assert.equal(yield* confirmed, scenario === "unclaimed start");
        if (scenario === "unclaimed start") return;
        if (scenario === "manual restart") {
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.activeAttemptId,
            replacement,
          );
          assert.isEmpty(
            yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId} AND effect_type = 'provider-turn.interrupt-owned'`,
          );
        }
        yield* apply("terminal-turn", {
          type: "provider-turn.updated",
          payload: { ...turn, status: "interrupted", completedAt: now },
        });
        assert.isFalse(yield* confirmed);
        yield* apply("provider-settled", {
          type: "run-attempt.updated",
          payload: {
            ...attempt,
            providerTurnId: turn.id,
            status: "interrupted",
            completedAt: now,
            providerSettlement: {
              runAttemptId: attempt.id,
              providerTurnId: turn.id,
              status: "interrupted",
              completedAt: now,
            },
          },
        });
        assert.equal((yield* stop).sequence, receipt.sequence);
        assert.isTrue(yield* confirmed);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["witnessed exit", "loss of a legacy shell"] as const)(
    "task Stop requires a closed Cursor shell roster and handles %s",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:owned-stop:unconfirmed-shell");
        yield* createWatchingThread(threadId, 31);
        yield* send(threadId, "original", "start_immediately");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[0]!;
        const attempt = projection.attempts[0]!;
        const provider = {
          ...projection.providerThreads.find(({ id }) => id === attempt.providerThreadId)!,
          driver: ProviderDriverKind.make("cursor"),
          providerSessionId: ProviderSessionId.make("session:owned-stop:cursor"),
        };
        const now = yield* DateTime.now;
        const commandId = CommandId.make("command:owned-stop:unconfirmed-shell");
        yield* projections.apply({
          id: EventId.make("event:owned-stop:unconfirmed-shell:run"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        });
        const stop = orchestrator.dispatch({ type: "thread.stop", threadId, commandId }).pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: run.id,
            verify: () => Effect.succeed(true),
          }),
        );
        const shell = { taskId: "shell", runId: run.id };
        const providerUpdate = (name: string, payload: typeof provider) =>
          projections.apply({
            id: EventId.make(`event:owned-stop:unconfirmed-shell:${name}`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload,
          });
        const turn = {
          id: ProviderTurnId.make("turn:owned-stop:unconfirmed-shell"),
          providerThreadId: provider.id,
          runAttemptId: attempt.id,
          nodeId: attempt.rootNodeId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
        };
        yield* providerUpdate("initial-roster", provider);
        yield* projections.apply({
          id: EventId.make("event:owned-stop:shell-roster-turn"),
          type: "provider-turn.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: turn,
        });
        yield* projections.apply({
          id: EventId.make("event:owned-stop:cursor-provider-settled"),
          type: "run-attempt.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...attempt,
            status: "completed",
            completedAt: now,
            providerTurnId: turn.id,
            providerSettlement: {
              runAttemptId: attempt.id,
              providerTurnId: turn.id,
              status: "completed",
              completedAt: now,
            },
          },
        });
        const first = yield* stop;
        const stopStore = makeTaskStopStore(sql);
        const confirmed = stopStore.confirmed(threadId, commandId);
        assert.isFalse(yield* confirmed);
        assert.equal(yield* stopStore.proof(threadId, commandId), "cursor_roster_unclosed");
        const sealed = {
          id: EventId.make("event:owned-stop:unconfirmed-shell:shell-start-arrives"),
          type: "provider-thread.updated" as const,
          threadId,
          occurredAt: now,
          payload: {
            ...provider,
            pendingBackgroundTasks: [
              { ...shell, kind: "command" as const, attemptId: attempt.id },
              {
                taskId: "unrelated-shell",
                kind: "command" as const,
                runId: RunId.make("run:unrelated-shell"),
                attemptId: RunAttemptId.make("attempt:unrelated-shell"),
              },
            ],
          },
        };
        const sink = yield* EventSink.EventSinkV2;
        const publishRoster = (event: typeof sealed) =>
          sink.writeIfRunCurrent({
            threadId,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "completed",
            backgroundShellRosterClosedFor: attempt.id,
            events: [event],
          });
        assert.isTrue((yield* publishRoster(sealed)).committed);
        assert.isTrue(
          (yield* publishRoster({
            ...sealed,
            id: EventId.make("event:owned-stop:unconfirmed-shell:repeat-roster"),
          })).committed,
        );
        assert.isFalse(yield* confirmed);
        assert.equal(yield* stopStore.proof(threadId, commandId), "unsettled_effects");
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const controls = (yield* outbox.listByCommandId(commandId)).filter(
          ({ request }) => request.type === "provider-turn.interrupt-owned",
        );
        assert.lengthOf(controls, 1);
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "Fixture already projected the completed provider start.",
        });
        const workerId = "owned-shell-stop";
        const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId, lane: "control" }));
        assert.deepEqual(claim.request, {
          type: "provider-turn.interrupt-owned",
          providerThreadId: provider.id,
          providerSessionId: provider.providerSessionId,
          providerTurnId: turn.id,
          runId: run.id,
          attemptId: attempt.id,
          backgroundTaskId: shell.taskId,
        });
        if (outcome === "loss of a legacy shell") {
          yield* providerUpdate("worker-lost", {
            ...provider,
            pendingBackgroundTasks: [],
            unconfirmedBackgroundTasks: [shell],
          });
        }
        yield* providerUpdate("later-roster", { ...provider, pendingBackgroundTasks: [] });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const updatedProvider = after.providerThreads.find(({ id }) => id === provider.id)!;
        assert.isEmpty(updatedProvider.pendingBackgroundTasks ?? []);
        assert.deepEqual(
          updatedProvider.unconfirmedBackgroundTasks ?? [],
          outcome === "loss of a legacy shell" ? [shell] : [],
        );
        assert.equal((yield* stop).sequence, first.sequence);
        assert.isFalse(yield* confirmed);
        assert.isTrue(yield* outbox.succeed({ effectId: claim.id, workerId, claim }));
        assert.equal(yield* confirmed, outcome === "witnessed exit");
        assert.equal(
          yield* stopStore.proof(threadId, commandId),
          outcome === "witnessed exit" ? "confirmed" : "pending_background_shells",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a delayed task Stop preserves unrelated runs, queued input and the watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threadId = ThreadId.make("thread:owned-stop-delayed");
      yield* createWatchingThread(threadId, 31);
      yield* send(threadId, "original", "start_immediately");
      const [original] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:owned-stop-original-completed"),
        type: "run.updated",
        threadId,
        runId: original!.id,
        occurredAt: now,
        payload: { ...original!, status: "completed", completedAt: now },
      });
      yield* send(threadId, "unrelated", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const successor = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      const at = DateTime.formatIso(now);
      yield* sql`INSERT INTO jones_thread_result_dependencies
      (dependency_id,waiter_thread_id,waiter_run_id,target_thread_id,target_label,
       operation_id,state,observation_json,changed_sequence,created_at,updated_at)
      VALUES ('successor-wait',${threadId},${successor.id},'receiver','Receiver',
       'successor-operation','awaiting','{}',0,${at},${at}),
       ('original-wait',${threadId},${original!.id},'receiver','Receiver',
       'original-operation','resolved','{}',0,${at},${at})`;
      const waits = () => sql`SELECT dependency_id, state FROM jones_thread_result_dependencies
      WHERE waiter_thread_id=${threadId} ORDER BY dependency_id`;
      const waiterGeneration = () => sql`SELECT generation FROM jones_thread_result_fences
      WHERE origin_environment_id='local-waiter' AND operation_id=${threadId}`;
      const command = {
        type: "thread.stop",
        commandId: CommandId.make("command:owned-stop-delayed"),
        threadId,
      } as const;
      const stop = orchestrator.dispatch(command).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: original!.id,
          verify: () => Effect.succeed(true),
        }),
      );
      const applied = yield* stop;
      assert.equal((yield* stop).sequence, applied.sequence);
      assert.deepEqual(yield* waits(), [
        { dependency_id: "original-wait", state: "released" },
        { dependency_id: "successor-wait", state: "awaiting" },
      ]);
      assert.isEmpty(yield* waiterGeneration());
      const receipt = yield* receipts.getByCommandId(command.commandId);
      assert.equal(receipt._tag === "Some" && receipt.value.commandType, TASK_OWNED_STOP_RECEIPT);
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "starting", "queued"],
        watched: [31],
      });
      yield* orchestrator.dispatch({
        ...command,
        commandId: CommandId.make("command:whole-thread-stop"),
      });
      assert.deepEqual(yield* waits(), [
        { dependency_id: "original-wait", state: "released" },
        { dependency_id: "successor-wait", state: "released" },
      ]);
      assert.deepEqual(yield* waiterGeneration(), [{ generation: 1 }]);
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "interrupted", "queued:held"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest)),
  );

  const descendantCompletions = [
    "before",
    "after",
    "queued",
    "promotion-race",
    "pruned",
    "pruned-promotion",
    "replacement-promotion",
  ] as const;

  it.effect.each(descendantCompletions)(
    "task Stop preserves a younger descendant that completes %s fan-out",
    (completion) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parentId = ThreadId.make("thread:owned-stop-parent");
        yield* createWatchingThread(parentId, 32);
        yield* send(parentId, "original", "start_immediately");
        const intermediate =
          completion === "pruned-promotion"
            ? yield* delegate(parentId, "intermediate subagent")
            : undefined;
        const capturedChild = yield* delegate(intermediate ?? parentId, "captured subagent");
        const ownedGrandchild = yield* delegate(capturedChild, "captured nested subagent");
        const replacement = completion === "replacement-promotion";
        const promotionRace =
          replacement || completion === "promotion-race" || completion === "pruned-promotion";
        const queuedWake = completion === "queued" || promotionRace;
        const completesAfterStop = completion === "after" || completion === "pruned";
        const [original] = (yield* orchestrator.getThreadProjection(parentId)).runs;
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:owned-stop-parent-completed"),
          type: "run.updated",
          threadId: parentId,
          runId: original!.id,
          occurredAt: now,
          payload: { ...original!, status: "completed", completedAt: now },
        });
        yield* send(parentId, "unrelated", "start_immediately");
        const laterChild = yield* delegate(parentId, "unrelated subagent");
        const [ownedGrandchildRun] = (yield* orchestrator.getThreadProjection(ownedGrandchild))
          .runs;
        const reserveRemote = (key: string) =>
          Effect.gen(function* () {
            const commandId = CommandId.make(key);
            yield* orchestrator.dispatch({
              type: "delegated_task.remote.request",
              commandId,
              parentThreadId: ownedGrandchild,
              parentRunId: ownedGrandchildRun!.id,
              parentNodeId: ownedGrandchildRun!.rootNodeId!,
              task: key,
              driver: ProviderDriverKind.make("remote"),
              modelSelection,
              completionWake: "always",
            });
            const task = (yield* orchestrator.getThreadProjection(ownedGrandchild)).subagents.find(
              (candidate) => candidate.prompt === key,
            )!;
            return readStopAfterRemoteReservation(
              sql,
              ownedGrandchild,
              commandId,
              task.id,
              ownedGrandchildRun!.id,
            );
          });
        const olderReservationStopped =
          completion === "after"
            ? yield* reserveRemote("command:older-remote-reservation")
            : undefined;
        let replacementGrandchild: ThreadId | undefined;
        if (replacement) {
          const child = yield* orchestrator.getThreadProjection(capturedChild);
          const [run] = child.runs;
          const [first] = child.attempts;
          assert.ok(run);
          assert.ok(first);
          const attemptId = RunAttemptId.make("attempt:descendant-manual-replacement");
          const rootNodeId = NodeId.make("node:descendant-manual-replacement");
          const start = child.nodes.find(({ id }) => id === first.rootNodeId)!;
          yield* projections.apply({
            id: EventId.make("event:descendant-replacement-attempt"),
            type: "run-attempt.created",
            threadId: capturedChild,
            occurredAt: now,
            payload: {
              ...first,
              id: attemptId,
              rootNodeId,
              reason: "steering_restart",
              attemptOrdinal: 2,
            },
          });
          yield* projections.apply({
            id: EventId.make("event:descendant-replacement-node"),
            type: "node.updated",
            threadId: capturedChild,
            occurredAt: now,
            payload: { ...start, id: rootNodeId, rootNodeId },
          });
          yield* projections.apply({
            id: EventId.make("event:descendant-replacement-run"),
            type: "run.updated",
            threadId: capturedChild,
            occurredAt: now,
            payload: { ...run, rootNodeId, activeAttemptId: attemptId },
          });
          replacementGrandchild = yield* delegate(
            capturedChild,
            "replacement child born before Stop",
          );
        }
        const commandId = CommandId.make("command:owned-stop-parent");
        yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId: parentId }).pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: original!.id,
            verify: () => Effect.succeed(true),
          }),
        );
        const lateGrandchild =
          replacementGrandchild ?? (yield* delegate(capturedChild, "nested subagent born later"));
        const newerReservationStopped =
          completion === "after"
            ? yield* reserveRemote("command:newer-remote-reservation")
            : undefined;
        const parent = yield* orchestrator.getThreadProjection(parentId);
        const taskIds = parent.subagents
          .filter((task) => task.childThreadId === (intermediate ?? capturedChild))
          .map(({ id }) => id);
        assert.lengthOf(taskIds, 1);
        const allowed = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
            return (
              (yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
                sql,
                sql`${threadId}`,
                sql`${run!.id}`,
              )}`).length !== 0
            );
          });
        assert.equal(yield* allowed(capturedChild), replacement);
        assert.isFalse(yield* allowed(ownedGrandchild));
        assert.isTrue(yield* allowed(laterChild));
        assert.isTrue(yield* allowed(lateGrandchild));
        if (completion === "pruned") {
          // The child follow-up's scope survives, but its nested task update no longer does.
          yield* sql`DELETE FROM orchestration_events
          WHERE stream_id = ${capturedChild} AND event_type = 'subagent.updated'
            AND json_extract(payload_json, '$.childThreadId') = ${ownedGrandchild}`;
        }
        if (intermediate !== undefined) {
          yield* sql`DELETE FROM orchestration_events WHERE
          (stream_id = ${intermediate} AND event_type = 'subagent.updated'
            AND json_extract(payload_json, '$.childThreadId') = ${capturedChild})
          OR (stream_id IN (${capturedChild}, ${ownedGrandchild}) AND event_type = 'run.created')`;
          assert.isFalse(yield* allowed(capturedChild));
          assert.isFalse(yield* allowed(ownedGrandchild));
          assert.isTrue(yield* allowed(lateGrandchild));
        }
        const finishRun = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
            yield* projections.apply({
              id: EventId.make(`event:fixture-completed:${threadId}`),
              type: "run.updated",
              threadId,
              runId: run!.id,
              occurredAt: now,
              payload: { ...run!, status: "completed", completedAt: now },
            });
            return run!.id;
          });
        if (!completesAfterStop) {
          yield* orchestrator.recoverDelegatedTask(ownedGrandchild, {
            sourceRunId: yield* finishRun(ownedGrandchild),
          });
          const parentRunId = yield* finishRun(capturedChild);
          if (queuedWake)
            yield* send(capturedChild, "unrelated work holds the queue", "start_immediately");
          const child = yield* orchestrator.getThreadProjection(capturedChild);
          const delivery = child.runs[0]!.delegatedCompletion!.delivery!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make("command:starting-older-wake"),
            threadId: capturedChild,
            messageId: delivery.messageId,
            text: "Earlier nested task completed",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          });
          if (completion === "before") yield* orchestrator.resumeQueuedRuns;
          assert.deepEqual(
            (yield* threadState(capturedChild)).runs,
            completion === "before"
              ? ["completed", "starting"]
              : ["completed", "starting", "queued"],
          );
          yield* orchestrator.recoverDelegatedTask(lateGrandchild, {
            sourceRunId: yield* finishRun(lateGrandchild),
          });
          const pending = (yield* orchestrator.getThreadProjection(capturedChild)).subagents.find(
            (task) => task.childThreadId === lateGrandchild,
          );
          assert.equal(
            pending?.completionDelivery?.state,
            completion === "before" ? "pending" : "claimed",
          );
          if (queuedWake)
            assert.equal(
              (yield* orchestrator.getThreadProjection(capturedChild)).runs[0]?.delegatedCompletion
                ?.delivery?.taskIds.length,
              2,
            );
          if (promotionRace) {
            const active = (yield* orchestrator.getThreadProjection(capturedChild)).runs.find(
              (run) => run.status === "starting",
            )!;
            yield* projections.apply({
              id: EventId.make("event:owned-stop-unrelated-completed"),
              type: "run.updated",
              threadId: capturedChild,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status: "completed", completedAt: now },
            });
            yield* orchestrator.resumeQueuedRuns;
            assert.deepEqual((yield* threadState(capturedChild)).runs, [
              "completed",
              "completed",
              "queued",
            ]);
          }
        }
        yield* threads.stopDelegatedTasks({ threadId: parentId, commandId, ownedTaskIds: taskIds });
        if (intermediate !== undefined) {
          const fanout = (yield* outbox.listByThreadId(intermediate)).find(
            (effect) => effect.request.type === "delegated-tasks.stop-owned",
          );
          assert.equal(fanout?.request.type, "delegated-tasks.stop-owned");
          if (fanout?.request.type !== "delegated-tasks.stop-owned") return;
          yield* threads.stopDelegatedTasks({
            threadId: intermediate,
            commandId: fanout.commandId,
            ownedTaskIds: fanout.request.taskIds,
            rootStop: fanout.request.rootStop,
          });
        }
        const nested = (yield* outbox.listByThreadId(capturedChild)).find(
          (effect) => effect.request.type === "delegated-tasks.stop-owned",
        );
        assert.equal(nested?.request.type, "delegated-tasks.stop-owned");
        if (nested?.request.type !== "delegated-tasks.stop-owned") return;
        if (olderReservationStopped !== undefined && newerReservationStopped !== undefined) {
          assert.deepEqual(yield* olderReservationStopped, [{ stopped: 1 }]);
          assert.deepEqual(yield* newerReservationStopped, [{ stopped: 0 }]);
        }
        yield* threads.stopDelegatedTasks({
          threadId: capturedChild,
          commandId: nested.commandId,
          ownedTaskIds: nested.request.taskIds,
          rootStop: nested.request.rootStop,
        });
        assert.deepEqual(
          (yield* threadState(capturedChild)).runs,
          completesAfterStop
            ? ["interrupted"]
            : promotionRace
              ? ["completed", "completed", "starting"]
              : queuedWake
                ? ["completed", "starting", "queued"]
                : ["completed", "interrupted"],
        );
        assert.deepEqual((yield* threadState(ownedGrandchild)).runs, [
          completesAfterStop ? "interrupted" : "completed",
        ]);
        assert.deepEqual((yield* threadState(laterChild)).runs, ["starting"]);
        if (completesAfterStop) {
          assert.deepEqual((yield* threadState(lateGrandchild)).runs, ["starting"]);
          yield* orchestrator.recoverDelegatedTask(lateGrandchild, {
            sourceRunId: yield* finishRun(lateGrandchild),
          });
        }
        const child = yield* orchestrator.getThreadProjection(capturedChild);
        const lateTask = child.subagents.find((task) => task.childThreadId === lateGrandchild)!;
        assert.equal(lateTask.status, "completed");
        assert.equal(lateTask.completionDelivery?.state, "claimed");
        const survivingDelivery = child.runs[0]?.delegatedCompletion?.delivery;
        assert.deepEqual(survivingDelivery?.taskIds, [lateTask.id]);
        if (queuedWake) {
          const wake = child.messages.find(({ id }) => id === survivingDelivery?.messageId);
          assert.deepEqual(wake?.delegatedCompletion?.taskIds, [lateTask.id]);
        }
        assert.include(
          yield* projections.getRecoveryThreadIds("delegated-completions"),
          capturedChild,
        );
        assert.deepEqual(yield* threadState(parentId), {
          runs: ["completed", "starting"],
          watched: [32],
        });
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps the root Stop pending after local fan-out until a linked descendant confirms",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const scope = makeTaskStopStore(yield* SqlClient.SqlClient);
        const parent = ThreadId.make("thread:owned-stop-linked-descendant");
        yield* createWatchingThread(parent, 38);
        yield* send(parent, "original", "start_immediately");
        const child = yield* delegate(parent, "intermediate local task");
        const [childRun] = (yield* orchestrator.getThreadProjection(child)).runs;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:linked-descendant-reserve"),
          parentThreadId: child,
          parentRunId: childRun!.id,
          parentNodeId: childRun!.rootNodeId!,
          driver: ProviderDriverKind.make("remote"),
          task: "Linked descendant",
          modelSelection,
        });
        const [task] = (yield* orchestrator.getThreadProjection(child)).subagents;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.bind",
          commandId: CommandId.make("command:linked-descendant-bind"),
          parentThreadId: child,
          taskId: task!.id,
          remoteChild: {
            environmentId: EnvironmentId.make("environment:linked-descendant"),
            threadId: ThreadId.make("thread:linked-descendant"),
            runId: RunId.make("run:linked-descendant"),
            label: "Linked descendant",
          },
        });
        const commandId = CommandId.make("command:root-stop-linked-descendant");
        const parentProjection = yield* orchestrator.getThreadProjection(parent);
        yield* orchestrator.dispatch({ type: "thread.stop", threadId: parent, commandId }).pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: parentProjection.runs[0]!.id,
            verify: () => Effect.succeed(true),
          }),
        );
        for (const threadId of [parent, child]) {
          const fanout = (yield* outbox.listByThreadId(threadId)).find(
            ({ request }) => request.type === "delegated-tasks.stop-owned",
          );
          assert.equal(fanout?.request.type, "delegated-tasks.stop-owned");
          if (fanout?.request.type !== "delegated-tasks.stop-owned") return;
          yield* threads.stopDelegatedTasks({
            threadId,
            commandId: fanout.commandId,
            ownedTaskIds: fanout.request.taskIds,
            rootStop: fanout.request.rootStop,
          });
          yield* scope.confirmEffect(fanout.commandId);
        }
        assert.isFalse(yield* scope.confirmed(parent, commandId));
        assert.equal(yield* scope.proof(parent, commandId), "unstopped_remote_subtask");
        const [stopped] = (yield* orchestrator.getThreadProjection(child)).subagents;
        assert.equal(stopped?.status, "interrupted");
        assert.isString(stopped?.result);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:linked-descendant-stop-confirmed"),
          parentThreadId: child,
          taskId: task!.id,
          status: "interrupted",
          result: stopped!.result!,
          stoppedThere: "stopped",
          stopCount: stopped!.remoteChild?.stopCount ?? 0,
        });
        assert.isTrue(yield* scope.confirmed(parent, commandId));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a manual restart keeps scoped Stop on the original attempt's descendants", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = ThreadId.make("thread:owned-stop-manual-restart");
      yield* createWatchingThread(parent, 33);
      yield* send(parent, "original", "start_immediately");
      const child = yield* delegate(parent, "task later restarted manually");
      const originalGrandchild = yield* delegate(child, "delegate of the original attempt");
      const projection = yield* orchestrator.getThreadProjection(child);
      const [run] = projection.runs;
      const originalAttempt = projection.attempts.find(
        (attempt) => attempt.id === run!.activeAttemptId,
      )!;
      const reserveRemote = (key: string, parentNodeId: NodeId) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(key);
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: child,
            parentRunId: run!.id,
            parentNodeId,
            task: key,
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
            completionWake: "always",
          });
          const task = (yield* orchestrator.getThreadProjection(child)).subagents.find(
            (candidate) => candidate.prompt === key,
          )!;
          return readStopAfterRemoteReservation(sql, child, commandId, task.id, run!.id);
        });
      const originalReservation = yield* reserveRemote(
        "command:original-reservation",
        originalAttempt.rootNodeId,
      );
      const manualId = RunAttemptId.make("attempt:manual-restart");
      const manualRoot = NodeId.make("node:manual-restart");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:manual-restart-attempt"),
        type: "run-attempt.created",
        threadId: child,
        runId: run!.id,
        occurredAt: now,
        payload: {
          ...originalAttempt,
          id: manualId,
          rootNodeId: manualRoot,
          reason: "steering_restart",
          attemptOrdinal: originalAttempt.attemptOrdinal + 1,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:manual-restart-root"),
        type: "node.updated",
        threadId: child,
        runId: run!.id,
        occurredAt: now,
        payload: {
          ...projection.nodes.find(({ id }) => id === run!.rootNodeId)!,
          id: manualRoot,
          rootNodeId: manualRoot,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:manual-restart-active"),
        type: "run.updated",
        threadId: child,
        runId: run!.id,
        occurredAt: now,
        payload: { ...run!, activeAttemptId: manualId, rootNodeId: manualRoot },
      });
      const grandchild = yield* delegate(child, "delegate of the manual attempt");
      const manualReservation = yield* reserveRemote("command:manual-reservation", manualRoot);
      const [original] = (yield* orchestrator.getThreadProjection(parent)).runs;
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:owned-stop-before-manual-grandchild-start"),
          threadId: parent,
        })
        .pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: original!.id,
            verify: () => Effect.succeed(true),
          }),
        );
      assert.deepEqual(yield* originalReservation, [{ stopped: 1 }]);
      assert.deepEqual(yield* manualReservation, [{ stopped: 0 }]);
      const [originalDescendant] = (yield* orchestrator.getThreadProjection(originalGrandchild))
        .runs;
      assert.isEmpty(
        yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
          sql,
          sql`${originalGrandchild}`,
          sql`${originalDescendant!.id}`,
        )}`,
      );
      const [descendant] = (yield* orchestrator.getThreadProjection(grandchild)).runs;
      assert.lengthOf(
        yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
          sql,
          sql`${grandchild}`,
          sql`${descendant!.id}`,
        )}`,
        1,
      );
      for (const threadId of [parent, child]) {
        const fanout = (yield* outbox.listByThreadId(threadId)).find(
          ({ request }) => request.type === "delegated-tasks.stop-owned",
        );
        assert.ok(fanout?.request.type === "delegated-tasks.stop-owned");
        yield* threads.stopDelegatedTasks({
          threadId,
          commandId: fanout.commandId,
          ownedTaskIds: fanout.request.taskIds,
          rootStop: fanout.request.rootStop,
        });
      }
      assert.deepEqual((yield* threadState(originalGrandchild)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(grandchild)).runs, ["starting"]);
      assert.equal(
        (yield* orchestrator.getThreadProjection(child)).runs[0]?.activeAttemptId,
        manualId,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["queued predecessor wake", "live predecessor turn"] as const)(
    "an accepted in-place SEND Stop preserves its %s",
    (scenario) => {
      const unused = () => Effect.die("This fixture only opens the synthetic session.");
      const fixtureAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...adapter,
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              driver: adapter.driver,
              instanceId,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver: adapter.driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: input.runtimePolicy.cwd ?? process.cwd(),
                model: modelSelection.model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              ensureThread: unused,
              resumeThread: unused,
              startTurn: unused,
              steerTurn: unused,
              interruptTurn: unused,
              respondToRuntimeRequest: unused,
              readThreadSnapshot: unused,
              rollbackThread: unused,
              forkThread: unused,
            };
          }),
      };
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:owned-stop-in-place");
        yield* createWatchingThread(threadId, 34);
        yield* send(threadId, "predecessor", "start_immediately");
        const now = yield* DateTime.now;
        const before = yield* orchestrator.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const predecessor = before.attempts[0]!;
        let wakeRunId: RunId | undefined;
        if (scenario === "queued predecessor wake") {
          const childId = yield* delegate(threadId, "predecessor task");
          const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make("event:predecessor-task-completed"),
            type: "run.updated",
            threadId: childId,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          });
          yield* orchestrator.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
          const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          const delivery = parent.delegatedCompletion!.delivery!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:predecessor-wake"),
            threadId,
            messageId: delivery.messageId,
            text: "Original delegated task completed",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: run.id,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          });
          const wake = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          assert.equal(wake.status, "queued");
          wakeRunId = wake.id;
        } else {
          const providerThread = before.providerThreads.find(
            ({ id }) => id === run.providerThreadId,
          )!;
          const providerSessionId = ProviderSessionId.make("session:in-place-predecessor");
          yield* sessions.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
            revalidateStartAdmission: Effect.void,
          });
          assert.isTrue(Option.isSome(yield* sessions.get(providerSessionId)));
          yield* projections.apply({
            id: EventId.make("event:live-predecessor-session"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: { ...providerThread, providerSessionId },
          });
          yield* projections.apply({
            id: EventId.make("event:live-predecessor-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("turn:in-place-predecessor"),
              providerThreadId: providerThread.id,
              nodeId: predecessor.rootNodeId,
              runAttemptId: predecessor.id,
              ordinal: 1,
              nativeTurnRef: null,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          });
        }
        const attempt = {
          ...predecessor,
          id: RunAttemptId.make("attempt:in-place-linked-send"),
          rootNodeId: NodeId.make("node:in-place-linked-send"),
          reason: "steering_restart" as const,
          attemptOrdinal: predecessor.attemptOrdinal + 1,
        };
        yield* projections.apply({
          id: EventId.make("event:in-place-linked-attempt"),
          type: "run-attempt.created",
          threadId,
          occurredAt: now,
          payload: attempt,
        });
        yield* projections.apply({
          id: EventId.make("event:in-place-linked-node"),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: { ...before.nodes[0]!, id: attempt.rootNodeId, rootNodeId: attempt.rootNodeId },
        });
        const current = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* projections.apply({
          id: EventId.make("event:in-place-linked-run"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...current, activeAttemptId: attempt.id, rootNodeId: attempt.rootNodeId },
        });
        if (wakeRunId === undefined) {
          const at = DateTime.formatIso(now);
          yield* sql`INSERT INTO jones_thread_result_dependencies
          (dependency_id,waiter_thread_id,waiter_run_id,target_thread_id,target_label,
           operation_id,state,observation_json,changed_sequence,created_at,updated_at)
          VALUES ('owner-wait',${threadId},${run.id},'receiver','Receiver',
           'owner-operation','awaiting','{}',0,${at},${at})`;
          yield* outbox.enqueue([
            {
              id: "effect:fixture:captured-prestart-restart",
              commandId: CommandId.make("command:fixture:captured-prestart-restart"),
              threadId,
              request: {
                type: "provider-turn.restart",
                providerSessionId: ProviderSessionId.make("session:in-place-predecessor"),
                providerThreadId: predecessor.providerThreadId,
                providerTurnId: ProviderTurnId.make("turn:in-place-predecessor"),
                interruptedAttemptId: predecessor.id,
                runId: run.id,
              },
            },
          ]);
        }
        const commandId = CommandId.make("command:stop-in-place-linked-send");
        yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId }).pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: run.id,
            verify: () => Effect.succeed({ startAttemptId: attempt.id }),
          }),
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs[0]?.status, "interrupted");
        if (wakeRunId !== undefined)
          assert.equal(after.runs.find(({ id }) => id === wakeRunId)?.status, "queued");
        assert.isFalse(
          (yield* outbox.listByThreadId(threadId)).some(
            (effect) =>
              effect.commandId === commandId &&
              effect.request.type === "provider-turn.interrupt-owned",
          ),
        );
        assert.isTrue(yield* makeTaskStopStore(sql).confirmed(threadId, commandId));
        if (wakeRunId === undefined) {
          assert.deepEqual(
            yield* sql`SELECT state FROM jones_thread_result_dependencies
          WHERE dependency_id = 'owner-wait'`,
            [{ state: "awaiting" }],
          );
          const pending = yield* outbox.listByThreadId(threadId);
          assert.isTrue(
            pending.some(
              (effect) =>
                effect.request.type === "provider-turn.start" &&
                effect.request.runId === run.id &&
                effect.status === "pending",
            ),
          );
          assert.equal(
            pending.find(({ id }) => id === "effect:fixture:captured-prestart-restart")?.status,
            "cancelled",
          );
          const publicStop = CommandId.make("command:public-stop-retained-predecessor");
          const command = { type: "thread.stop", commandId: publicStop, threadId } as const;
          const stopped = yield* orchestrator.dispatch(command);
          const replayed = yield* orchestrator.dispatch(command);
          // The MCP reply identifies its interrupted run from these committed events.
          const markers = stopped.storedEvents.filter(
            ({ event }) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId === ProviderTurnId.make("turn:in-place-predecessor"),
          );
          assert.lengthOf(markers, 1);
          assert.equal(markers[0]?.event.runId, run.id);
          assert.deepEqual(replayed.storedEvents, stopped.storedEvents);
          assert.isTrue(
            (yield* outbox.listByCommandId(publicStop)).some(
              (effect) =>
                effect.request.type === "provider-turn.interrupt" &&
                effect.request.providerTurnId === ProviderTurnId.make("turn:in-place-predecessor"),
            ),
          );
        }
      }).pipe(Effect.provide(makeLayerTest(fixtureAdapter)));
    },
  );

  it.effect.each(["linked root", "local descendant", "nested descendant"] as const)(
    "task Stop retains an accepted failover after event pruning on a %s",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const root = ThreadId.make("thread:owned-stop-pruned-failover");
        yield* createWatchingThread(root, 39);
        yield* send(root, "original", "start_immediately");
        const threadId =
          scenario === "linked root" ? root : yield* delegate(root, "failover child");
        const [source] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.ok(source);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:owned-stop:failover-source"),
          threadId,
          type: "run.updated",
          occurredAt: now,
          payload: { ...source, status: "failed", completedAt: now },
        });
        yield* send(threadId, "continuation", "start_immediately");
        const [, continuation] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.ok(continuation);
        const continueCommand = `send:${threadId}:continuation`;
        yield* sql`INSERT INTO jones_codex_failover_steps
      (switch_command_id, thread_id, chain_root_run_id, origin_run_id, origin_provider_turn_id,
        source_instance_id, source_failure, target_instance_id, saved_selection_json,
        continuation_selection_json, continue_command_id, continue_message_id, status, created_at, updated_at)
      VALUES ('fixture:failover-switch', ${threadId}, ${source.id}, ${source.id}, 'fixture:provider-turn',
        ${instanceId}, 'usage_limit', ${instanceId}, '{}', '{}', ${continueCommand},
        ${continuation.userMessageId}, 'continued', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)})`;
        const pruned =
          yield* sql`DELETE FROM orchestration_events WHERE command_id = ${continueCommand}
      AND event_type IN ('run.created', 'message.updated') RETURNING event_type`;
        assert.lengthOf(pruned, 2);
        assert.deepEqual(yield* readStopFailoverContinuations(sql, threadId), [
          { originRunId: source.id, runId: continuation.id },
        ]);
        if (scenario !== "linked root") {
          const grandchild =
            scenario === "nested descendant"
              ? yield* delegate(threadId, "grandchild of failover run")
              : undefined;
          const reserve = Effect.fnUntraced(function* (parentId: ThreadId, description: string) {
            const parent = yield* orchestrator.getThreadProjection(parentId);
            const run = parent.runs.at(-1)!;
            const commandId = CommandId.make(`command:failover-reservation:${description}`);
            yield* orchestrator.dispatch({
              type: "delegated_task.remote.request",
              commandId,
              parentThreadId: parentId,
              parentRunId: run.id,
              parentNodeId: run.rootNodeId!,
              task: description,
              driver: ProviderDriverKind.make("remote"),
              modelSelection,
            });
            const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
              (candidate) => candidate.prompt === description,
            )!;
            return readStopAfterRemoteReservation(sql, parentId, commandId, task.id, run.id);
          });
          const olderReservation = yield* reserve(threadId, "older");
          const grandchildReservation =
            grandchild === undefined ? undefined : yield* reserve(grandchild, "older nested");
          const targetId = grandchild ?? threadId;
          const targetRun = (yield* orchestrator.getThreadProjection(targetId)).runs.at(-1)!;
          const checkStart = sql`SELECT 1 WHERE ${scopedTaskStartAllowed(
            sql,
            sql`${targetId}`,
            sql`${targetRun.id}`,
            sql`${targetRun.activeAttemptId}`,
            true,
          )}`;
          assert.lengthOf(yield* checkStart, 1);
          const parent = yield* orchestrator.getThreadProjection(root);
          yield* orchestrator
            .dispatch({
              type: "thread.stop",
              threadId: root,
              commandId: CommandId.make("command:failover-ancestor-stop"),
            })
            .pipe(
              Effect.provideService(ScopedTaskStop, {
                kind: "linked",
                originalRunId: parent.runs[0]!.id,
                verify: () => Effect.succeed(true),
              }),
            );
          assert.isEmpty(yield* checkStart);
          assert.deepEqual(yield* olderReservation, [{ stopped: 1 }]);
          if (grandchildReservation !== undefined)
            assert.deepEqual(yield* grandchildReservation, [{ stopped: 1 }]);
          assert.deepEqual(yield* yield* reserve(threadId, "younger"), [{ stopped: 0 }]);
          return;
        }
        yield* orchestrator
          .dispatch({
            type: "thread.stop",
            threadId,
            commandId: CommandId.make("command:owned-stop:pruned-failover"),
          })
          .pipe(
            Effect.provideService(ScopedTaskStop, {
              kind: "linked",
              originalRunId: source.id,
              verify: () => Effect.succeed(true),
            }),
          );
        assert.deepEqual((yield* threadState(threadId)).runs, ["failed", "interrupted"]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("task Stop disarms its pending usage-limit continuation before reset", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:owned-stop-usage-limit");
      yield* createWatchingThread(threadId, 34);
      yield* send(threadId, "original", "start_immediately");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const [run] = before.runs;
      assert.isDefined(run);
      const attempt = before.attempts.find((row) => row.id === run.activeAttemptId);
      assert.isDefined(attempt);
      const now = yield* DateTime.now;
      const reset = DateTime.add(now, { minutes: 1 });
      const resetAt = DateTime.formatIso(reset);
      yield* events.write({
        events: [
          {
            id: EventId.make("event:owned-stop-usage-limit-failed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
          {
            id: EventId.make("event:owned-stop-usage-limit-attempt-failed"),
            type: "run-attempt.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...attempt, status: "failed", completedAt: now },
          },
          {
            id: EventId.make("event:owned-stop-usage-limit-error"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:owned-stop-usage-limit-error"),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                code: null,
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      yield* orchestrator.autoArmLimitRecovery({
        commandId: CommandId.make("command:arm-owned-limit-reset"),
        threadId,
        limitRecovery: { runId: run.id, resetAt, autoResume: true },
      });
      const armed = (yield* projections.getLimitRecoveryCandidates({
        now: reset,
        autoResume: true,
        snooze: false,
      })).find((row) => row.id === threadId);
      assert.isDefined(armed);
      const scheduled = limitRecoveryCommand(armed, true, DateTime.toEpochMillis(reset));
      assert(scheduled?.type === "message.dispatch");
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:stop-owned-limit-reset"),
          threadId,
        })
        .pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: run.id,
            verify: () => Effect.succeed(true),
          }),
        );
      assert.isFalse((yield* projections.getThread(threadId)).limitRecovery?.autoResume);
      yield* TestClock.adjust("1 minute");
      yield* orchestrator.dispatch(scheduled);
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.isFalse(stopped.thread.limitRecovery?.autoResume);
      assert.deepEqual(
        stopped.runs.map(({ id }) => id),
        [run.id],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  const waitingRunFixture = (
    turnStatus: "completed" | "running" = "completed",
    recordTurn = true,
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stale-waiting-stop");
      yield* createWatchingThread(threadId, 30);
      yield* send(threadId, "work", "start_immediately");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      const run = { ...before.runs[0]!, status: "waiting" as const, startedAt: now };
      const turn = {
        id: ProviderTurnId.make("turn:stale-waiting-stop"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: turnStatus,
        startedAt: now,
        completedAt: turnStatus === "completed" ? now : null,
      };
      const attempt = {
        ...before.attempts.find((candidate) => candidate.id === run.activeAttemptId)!,
        providerTurnId: turn.id,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      const root = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        status: "waiting" as const,
        completedAt: null,
        checkpointScopeId: CheckpointScopeId.make("scope:stale-waiting-stop"),
      };
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stale-waiting-stop:${sequence++}`),
          threadId,
          occurredAt: now,
        } as OrchestrationV2DomainEvent);
      yield* apply({ type: "run.updated", payload: run });
      yield* apply({ type: "run-attempt.updated", payload: attempt });
      yield* apply({ type: "node.updated", payload: root });
      if (recordTurn) yield* apply({ type: "provider-turn.updated", payload: turn });
      const stop = {
        type: "thread.stop" as const,
        commandId: CommandId.make("stop:stale-waiting"),
        threadId,
      };
      const settle = {
        type: "thread.settle" as const,
        commandId: CommandId.make("settle:stale-waiting"),
        threadId,
      };
      const backgroundSettle = {
        type: "thread.background-work.settle" as const,
        commandId: CommandId.make("background-settle:stale-waiting"),
        threadId,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
      };
      return {
        orchestrator,
        threadId,
        run,
        attempt,
        root,
        turn,
        now,
        apply,
        stop,
        settle,
        backgroundSettle,
      };
    });

  it.effect.each([
    "persisted terminal",
    "absent session",
    "adapter idle",
    "adapter confirmed",
  ] as const)("Stop makes stale waiting finalization settleable with %s evidence", (evidence) =>
    Effect.gen(function* () {
      const adapterEvidence = evidence.startsWith("adapter");
      const f = yield* waitingRunFixture(
        evidence === "persisted terminal" ? "completed" : "running",
        !adapterEvidence,
      );
      const accepted = yield* f.orchestrator.dispatch(f.stop);
      const written = [...accepted.storedEvents];
      if (adapterEvidence) {
        // Stop cannot infer an outcome from a missing turn. A later adapter result supplies it.
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs[0]?.status,
          "waiting",
        );
        yield* f.apply({ type: "provider-turn.updated", payload: f.turn });
        const confirmed = yield* f.orchestrator.dispatch({
          ...f.backgroundSettle,
          ...(evidence === "adapter idle" ? { runOnly: true } : {}),
        });
        written.push(...confirmed.storedEvents);
      }
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.deepEqual(yield* threadState(f.threadId), { runs: ["interrupted"], watched: [] });
      assert.equal(
        after.attempts.find((attempt) => attempt.id === f.attempt.id)?.status,
        "completed",
      );
      assert.deepEqual(
        after.attempts.find((attempt) => attempt.id === f.attempt.id)?.completedAt,
        f.now,
      );
      assert.equal(
        after.providerTurns.find((turn) => turn.id === f.turn.id)?.status,
        evidence === "persisted terminal" ? "completed" : "interrupted",
      );
      assert.isFalse(written.some(({ event }) => event.type === "run-attempt.updated"));
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      assert.isFalse(
        (yield* outbox.listByThreadId(f.threadId)).some(
          (effect) =>
            effect.request.type === "checkpoint.capture" ||
            effect.request.type === "provider-turn.interrupt",
        ),
      );
      yield* f.orchestrator.dispatch(f.settle);
      assert.isNotNull((yield* f.orchestrator.getThreadProjection(f.threadId)).thread.settledAt);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "an idle adapter settles stale waiting finalization without confirming background work",
    () =>
      Effect.gen(function* () {
        const f = yield* waitingRunFixture("running");
        const itemId = TurnItemId.make("item:waiting-background");
        yield* f.apply({
          type: "turn-item.updated",
          payload: {
            id: itemId,
            threadId: f.threadId,
            runId: f.run.id,
            nodeId: f.root.id,
            providerThreadId: f.turn.providerThreadId,
            providerTurnId: f.turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Background command",
            startedAt: f.now,
            completedAt: null,
            updatedAt: f.now,
            type: "command_execution",
            input: "background work",
          },
        });
        yield* f.orchestrator.dispatch({ ...f.backgroundSettle, runOnly: true });
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(after.runs[0]?.status, "interrupted");
        assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, "running");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["pending", "running"] as const)(
    "Stop preserves waiting finalization with a %s checkpoint capture",
    (status) =>
      Effect.gen(function* () {
        const f = yield* waitingRunFixture();
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const id = `effect:checkpoint.capture:${f.run.id}`;
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:effect:checkpoint.capture:${f.run.id}`),
            threadId: f.threadId,
            request: {
              type: "checkpoint.capture",
              runId: f.run.id,
              scopeId: f.root.checkpointScopeId,
            },
          },
        ]);
        if (status === "running")
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running' WHERE effect_id = ${id}`;
        const before = yield* outbox.listByThreadId(f.threadId);
        const stopped = yield* f.orchestrator.dispatch(f.stop);
        const confirmed = yield* f.orchestrator.dispatch(f.backgroundSettle);
        assert.deepEqual(yield* threadState(f.threadId), { runs: ["waiting"], watched: [] });
        assert.isFalse(
          [...stopped.storedEvents, ...confirmed.storedEvents].some(
            ({ event }) => event.type === "run-attempt.updated" || event.type === "run.updated",
          ),
        );
        assert.deepEqual(yield* outbox.listByThreadId(f.threadId), before);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["newer attempt", "live attempt", "missing turn"] as const)(
    "Stop preserves unknown waiting finalization with a %s",
    (condition) =>
      Effect.gen(function* () {
        const f = yield* waitingRunFixture("completed", condition !== "missing turn");
        if (condition === "newer attempt") {
          const id = RunAttemptId.make("attempt:newer-waiting");
          yield* f.apply({
            type: "run-attempt.updated",
            payload: { ...f.attempt, id, attemptOrdinal: f.attempt.attemptOrdinal + 1 },
          });
          yield* f.apply({ type: "run.updated", payload: { ...f.run, activeAttemptId: id } });
        } else if (condition === "live attempt") {
          yield* f.apply({
            type: "run-attempt.updated",
            payload: { ...f.attempt, status: "running", completedAt: null },
          });
        }
        yield* f.orchestrator.dispatch(f.stop);
        if (condition !== "missing turn") yield* f.orchestrator.dispatch(f.backgroundSettle);
        assert.deepEqual(yield* threadState(f.threadId), { runs: ["waiting"], watched: [] });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("Stop of stale waiting finalization cancels only its owned blocking requests", () =>
    Effect.gen(function* () {
      const f = yield* waitingRunFixture();
      const otherRun = {
        ...f.run,
        id: RunId.make("run:other-waiting-request"),
        ordinal: 2,
        status: "completed" as const,
      };
      const otherRoot = {
        ...f.root,
        id: NodeId.make("node:other-waiting-request"),
        runId: otherRun.id,
        status: "completed" as const,
        completedAt: f.now,
      };
      yield* f.apply({ type: "run.created", payload: { ...otherRun, rootNodeId: otherRoot.id } });
      yield* f.apply({ type: "node.updated", payload: otherRoot });
      const request = {
        id: RuntimeRequestId.make("request:waiting-owned"),
        nodeId: f.root.id,
        providerTurnId: f.turn.id,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "not_resumable" as const, reason: "Lost runtime" },
        createdAt: f.now,
        resolvedAt: null,
      };
      const messageRequest = {
        ...request,
        id: RuntimeRequestId.make("request:waiting-message"),
        responseCapability: { type: "message" as const },
      };
      const otherRequest = {
        ...request,
        id: RuntimeRequestId.make("request:waiting-other"),
        nodeId: otherRoot.id,
      };
      for (const payload of [request, messageRequest, otherRequest])
        yield* f.apply({ type: "runtime-request.updated", payload });
      yield* f.orchestrator.dispatch(f.stop);
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(after.runs.find((run) => run.id === f.run.id)?.status, "interrupted");
      assert.deepEqual(
        after.runtimeRequests.map((item) => [item.id, item.status]).sort(),
        [
          [request.id, "cancelled"],
          [messageRequest.id, "pending"],
          [otherRequest.id, "pending"],
        ].sort(),
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "Stop of stale waiting finalization holds queued user work and Settle still refuses it",
    () =>
      Effect.gen(function* () {
        const f = yield* waitingRunFixture();
        yield* send(f.threadId, "queued user work", "queue_after_active");
        yield* f.orchestrator.dispatch(f.stop);
        assert.deepEqual(yield* threadState(f.threadId), {
          runs: ["interrupted", "queued:held"],
          watched: [],
        });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
        assert.isNull((yield* f.orchestrator.getThreadProjection(f.threadId)).thread.settledAt);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["run.interrupt", "thread.stop", "thread.stop after completion"] as const)(
    "%s commits Stop and drops partial orphan repair when a later child cannot be read",
    (type) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
        yield* createWatchingThread(parentThreadId, 1);
        yield* send(parentThreadId, "parent", "start_immediately");
        const idleChildThreadId = yield* delegate(parentThreadId, "idle original child");
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const idleChild = yield* orchestrator.getThreadProjection(idleChildThreadId);
        const original = parent.subagents[0]!;
        const orphanId = NodeId.make("node:000-idle-orphan");
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:unreadable-child:idle-run"),
          type: "run.updated",
          threadId: idleChildThreadId,
          occurredAt: now,
          payload: { ...idleChild.runs[0]!, status: "completed", completedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("event:unreadable-child:orphan"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...original,
            id: orphanId,
            status: "running",
            startedAt: DateTime.subtract(now, { seconds: 1 }),
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:unreadable-child:orphan-node"),
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.nodes.find((node) => node.id === original.id)!, id: orphanId },
        });
        const childThreadId = yield* delegate(parentThreadId, "unreadable child");
        yield* send(parentThreadId, "queued follow-up", "queue_after_active");
        const run = parent.runs[0]!;
        if (type === "thread.stop after completion")
          yield* projections.apply({
            id: EventId.make("event:unreadable-child:parent-completed"),
            type: "run.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          });
        yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = '{"obsolete":true}'
        WHERE thread_id = ${childThreadId}
      `;
        const command = {
          commandId: CommandId.make("stop:unreadable-child"),
          threadId: parentThreadId,
        };
        const stop =
          type === "run.interrupt"
            ? { ...command, type, runId: run.id, holdQueue: true }
            : { ...command, type: "thread.stop" as const };
        const accepted = yield* orchestrator.dispatch(stop);
        assert.notEqual(accepted.replayed, true);
        const replay = yield* orchestrator.dispatch(stop);
        assert.isTrue(replay.replayed);
        assert.deepEqual(replay.storedEvents, accepted.storedEvents);
        assert.deepEqual(yield* threadState(parentThreadId), {
          runs: [
            type === "thread.stop after completion" ? "completed" : "interrupted",
            "queued:held",
          ],
          watched: [],
        });
        const after = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(after.subagents.find((task) => task.id === orphanId)?.status, "running");
        assert.equal(after.nodes.find((node) => node.id === orphanId)?.status, "running");
        assert.isTrue(
          after.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === run.id,
          ),
        );
        assert.isFalse(
          accepted.storedEvents.some(
            ({ event }) =>
              (event.type === "subagent.updated" || event.type === "node.updated") &&
              event.payload.id === orphanId &&
              event.payload.status === "cancelled",
          ),
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.include(
          (yield* outbox.listByCommandId(command.commandId)).map((effect) => effect.request.type),
          "delegated-tasks.stop",
        );
        assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(parentThreadId, 2))));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaying accepted Stop skips a grandchild born after that Stop", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentId = ThreadId.make("thread:stop-resumed-child-delegation");
      yield* createWatchingThread(parentId, 29);
      yield* send(parentId, "parent input", "start_immediately");
      const childId = yield* delegate(parentId, "first child");
      const earlierId = yield* delegate(childId, "earlier grandchild");
      const commandId = CommandId.make("stop-resumed-child-delegation");
      yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId: parentId });
      const retry = threads.stopDelegatedTasks({
        threadId: parentId,
        commandId,
        acceptedStop: true,
      });
      yield* retry;
      assert.deepEqual((yield* threadState(childId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(earlierId)).runs, ["interrupted"]);

      yield* send(childId, "resume work", "start_immediately");
      const laterId = yield* delegate(childId, "later grandchild");
      yield* retry;
      assert.deepEqual((yield* threadState(childId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(laterId)).runs, ["starting"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaying task cancellation leaves a later grandchild running", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentId = ThreadId.make("thread:cancel-resumed-child-delegation");
      yield* createWatchingThread(parentId, 29);
      yield* send(parentId, "parent input", "start_immediately");
      const childId = yield* delegate(parentId, "first child");
      const earlierId = yield* delegate(childId, "earlier grandchild");
      const parent = yield* orchestrator.getThreadProjection(parentId);
      const taskId = parent.subagents.find((task) => task.childThreadId === childId)!.id;
      const command = {
        type: "thread.stop" as const,
        commandId: CommandId.make("cancel-resumed-child-delegation"),
        threadId: childId,
        stopDelegatedTasks: false,
      };
      const cancel = threads.cancelDelegatedTask({
        parentThreadId: parentId,
        taskId,
        command,
        stopDescendants: (remoteDispatch) =>
          threads.stopDelegatedTasks({
            threadId: childId,
            commandId: command.commandId,
            remoteDispatch,
          }),
      });
      yield* cancel;
      assert.deepEqual((yield* threadState(childId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(earlierId)).runs, ["interrupted"]);

      yield* send(childId, "resume work", "start_immediately");
      const laterId = yield* delegate(childId, "later grandchild");
      yield* cancel;
      assert.deepEqual((yield* threadState(childId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(laterId)).runs, ["starting"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("only explicit resume releases Stop-held work after user and agent messages", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-release");
      const agentSend = (text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`agent-send:${text}`),
          threadId,
          messageId: MessageId.make(`message:${threadId}:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-release"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

      // An agent's message starts on the idle thread, but the hold is the user's.
      yield* agentSend("agent nudge");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "interrupted",
        "queued:held",
        "starting",
      ]);
      const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-release:nudge-completed"),
        type: "run.updated",
        threadId,
        runId: nudge.id,
        occurredAt: now,
        payload: { ...nudge, status: "completed", completedAt: now },
      });

      // A scheduled task the user created is not the user coming back.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled-send"),
        threadId,
        messageId: MessageId.make(`message:${threadId}:scheduled`),
        text: "Nightly check",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
      });
      const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "interrupted",
        "queued:held",
        "completed",
        "starting",
      ]);
      yield* projections.apply({
        id: EventId.make("event:stop-release:scheduled-completed"),
        type: "run.updated",
        threadId,
        runId: scheduled.id,
        occurredAt: now,
        payload: { ...scheduled, status: "completed", completedAt: now },
      });

      // New work has its own queue cohort; the old Stop hold requires explicit resume.
      yield* send(threadId, "back", "start_immediately");
      yield* agentSend("task finished");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "interrupted",
        "queued:held",
        "completed",
        "completed",
        "starting",
        "queued",
      ]);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("explicit-resume-after-return"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "interrupted",
        "queued",
        "completed",
        "completed",
        "starting",
        "queued",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { ending: "interrupted", question: "resolved" },
    { ending: "completed", question: "pending" },
  ] as const)(
    "a $ending delegated task leaves its async question $question",
    ({ ending, question }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
        yield* createWatchingThread(parentThreadId, 20);
        yield* send(parentThreadId, "first", "start_immediately");
        const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        assert.equal(
          (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
            (node) => node.id === childRun.rootNodeId,
          )?.runId,
          childRun.id,
        );
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:stop-question:request"),
          type: "runtime-request.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:stop-question"),
            nodeId: childRun.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const request = Effect.map(
          orchestrator.getThreadProjection(childThreadId),
          (projection) => projection.runtimeRequests[0],
        );

        yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
        assert.equal((yield* request)?.status, "pending");
        if (ending === "interrupted") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-question-child"),
            threadId: childThreadId,
          });
        } else {
          yield* projections.apply({
            id: EventId.make(`event:stop-question:${ending}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
          });
        }
        yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
        const resolved = yield* request;
        assert.equal(resolved?.status, question);
        assert.equal(resolved?.decision, question === "resolved" ? "cancel" : undefined);
        const sql = yield* SqlClient.SqlClient;
        const store = makeCancellationStore(sql, makeJonesTablePresence(sql));
        const requestId = RuntimeRequestId.make("request:stop-question");
        assert.deepEqual(
          (yield* store.read([requestId])).get(requestId),
          question === "resolved"
            ? {
                threadId: childThreadId,
                cancellation: {
                  actorCategory: "system",
                  reason: "delegated_completion_cleanup",
                  recordedAt: DateTime.formatIso(resolved!.resolvedAt!),
                },
              }
            : undefined,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { followUp: "started its turn", startedBeforeRelease: true },
    { followUp: "was promoted", startedBeforeRelease: false },
    { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
    { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
  ])(
    "Force stop keeps only the session of a queued follow-up that $followUp",
    ({ startedBeforeRelease, switchesInstance = false, freshContext = false }) =>
      Effect.gen(function* () {
        const cwd = yield* ReplayWorkspace.checkpointWorkspace("thread-stop-force-stop-follow-up");
        const driver = adapter.driver;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const eventQueues = new Map<
          ProviderSessionId,
          Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
        >();
        const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        const interrupted: Array<ProviderAdapter.ProviderAdapterInterruptInput> = [];
        let opened = 0;
        // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
        // The session itself reports shared threads so fresh-context cleanup leaves the stopped
        // run's session to Force stop, as pending background work would.
        const adapterCapabilities = freshContext
          ? {
              ...CodexProviderCapabilities,
              sessions: {
                ...CodexProviderCapabilities.sessions,
                supportsMultipleProviderThreadsPerSession: false,
              },
            }
          : CodexProviderCapabilities;
        const liveAdapter = (
          instanceId: ProviderInstanceId,
        ): ProviderAdapter.ProviderAdapter["Service"] => ({
          ...adapter,
          instanceId,
          getCapabilities: () => Effect.succeed(adapterCapabilities),
          openSession: (input) =>
            Effect.gen(function* () {
              opened += 1;
              const now = yield* DateTime.now;
              const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              eventQueues.set(input.providerSessionId, events);
              return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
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
                  capabilities: CodexProviderCapabilities,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
                events: Stream.fromQueue(events),
                ensureThread: ({ threadId }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(
                      `provider-thread:${input.providerSessionId}:${threadId}`,
                    ),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    started.push(turn);
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: {
                          driver,
                          nativeId: `native:${turn.attemptId}`,
                          strength: "strong",
                        },
                        ordinal: turn.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    });
                  }),
                steerTurn: () => Effect.die("unused"),
                interruptTurn: (interrupt) => Effect.sync(() => interrupted.push(interrupt)),
                respondToRuntimeRequest: () => Effect.die("unused"),
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              });
            }),
        });
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const registry = ProviderAdapterRegistry.ProviderAdapterRegistryV2;
        const layerAdapters = Layer.effect(
          registry,
          Effect.map(registry, (adapters) =>
            registry.of({
              ...adapters,
              // The two synthetic accounts expose the same native conversation history.
              getMetadata: (id) =>
                adapters.get(id).pipe(
                  Effect.map(({ driver }) => ({
                    driver,
                    continuationKey: "codex:test:shared-sessions",
                    enabled: true,
                    capabilities: adapterCapabilities,
                  })),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(
            ProviderAdapterRegistry.layerFromAdapters([
              liveAdapter(instanceId),
              liveAdapter(otherInstanceId),
            ]),
          ),
        );
        // Observe promotion before release, independently of the worker starting the new turn.
        const layerSessionsStartingFollowUpFirst = Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.gen(function* () {
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const promoted = orchestrator
              .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === 2 &&
                    event.payload.status === "starting",
                ),
                Stream.runHead,
              );
            return ProviderSessionManager.ProviderSessionManagerV2.of({
              ...sessions,
              releaseUnlessBusy: (input) =>
                promoted.pipe(
                  Effect.orDie,
                  Effect.andThen(
                    startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void,
                  ),
                  Effect.andThen(sessions.releaseUnlessBusy(input)),
                ),
            });
          }),
        );
        const layerLive = ThreadManagementService.layer.pipe(
          Layer.provide(layerSessionsStartingFollowUpFirst),
          Layer.provideMerge(
            Layer.mergeAll(
              layerDatabase,
              ProjectionStore.layer.pipe(
                Layer.provide(NodeCrypto.layerDigest),
                Layer.provide(layerDatabase),
              ),
              EventStore.layer.pipe(Layer.provide(layerDatabase)),
              EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
              ProviderReplayHarness.layerWithRegistry(
                { name: "thread-stop-force-stop-follow-up" },
                layerAdapters,
                { databaseLayer: layerDatabase, runEffectWorker: false },
              ),
            ),
          ),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const runningTurn = orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:force-stop-follow-up"),
            threadId,
            projectId: ProjectId.make("project:thread-stop"),
            title: "Force stop follow-up",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const firstRunning = yield* runningTurn;
          yield* send(threadId, "first", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(firstRunning);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:force-stop-follow-up"),
            threadId,
            messageId: MessageId.make("message:force-stop-follow-up"),
            text: "follow-up",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            ...(switchesInstance
              ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
              : {}),
            ...(freshContext ? { freshContext } : {}),
            createdBy: "user",
            creationSource: "web",
          });

          const result = yield* threads.forceStopThread({ threadId });
          yield* worker.drain();

          assert.deepEqual(
            started.map((turn) => turn.runOrdinal),
            [1, 2],
            "the queued follow-up did not start its turn",
          );
          assert.equal(
            opened,
            switchesInstance || freshContext ? 2 : 1,
            "Force stop tore down the session the follow-up was promoted onto",
          );
          const [stopped, followUp] = [started[0]!, started[1]!];
          const providerSessionId = followUp.providerThread.providerSessionId!;
          assert.equal(
            yield* sessions.isLive(stopped.providerThread.providerSessionId!),
            !switchesInstance && !freshContext,
            "Force stop kept the stopped run's session for a follow-up on another session",
          );
          assert.isFalse(
            interrupted.some((interrupt) =>
              String(interrupt.providerTurnId).includes(followUp.attemptId),
            ),
            "Force stop of the first run interrupted the follow-up's turn",
          );
          assert.isTrue(
            yield* sessions.isLive(providerSessionId),
            "Force stop of the first run released the session the follow-up's turn is running on",
          );
          assert.deepEqual(
            result,
            { outcome: "released", sharedWithThreadIds: [] },
            "Force stop detached the thread the follow-up runs on as if its session were shared",
          );

          // The first run's provider never confirms the stop; the follow-up's turn ends normally.
          yield* Queue.offer(eventQueues.get(providerSessionId)!, {
            type: "turn.terminal",
            driver,
            providerThreadId: followUp.providerThread.id,
            providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
            runOrdinal: followUp.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* worker.drain();
          yield* TestClock.adjust("31 minutes");
          assert.isFalse(
            yield* sessions.isLive(providerSessionId),
            "the stopped run's unconfirmed turn kept the session from going idle",
          );
        }).pipe(Effect.provide(layerLive));
      }),
  );

  it.effect("Stop reaches the provider while a steer on the same turn is still running", () =>
    Effect.gen(function* () {
      const cwd = yield* ReplayWorkspace.checkpointWorkspace("thread-stop-behind-steer");
      const driver = adapter.driver;
      const steerStarted = yield* Deferred.make<void>();
      const blockingSteerAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...adapter,
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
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
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                }).pipe(Effect.asVoid),
              // Cursor holds run.steer for minutes while the agent waits on its subagents.
              steerTurn: () =>
                Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Effect.never)),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            });
          }),
      };
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-behind-steer" },
              ProviderAdapterRegistry.layerFromAdapters([blockingSteerAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("thread:stop-behind-steer");
        const runningTurn = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:stop-behind-steer"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Stop behind steer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(threadId, "work", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(runningTurn);
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer:stop-behind-steer"),
          threadId,
          messageId: MessageId.make("message:stop-behind-steer:steer"),
          text: "Also do this.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: run.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(steerStarted);

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-behind-steer"),
          threadId,
        });
        const stopEffects = yield* outbox.listByCommandId(CommandId.make("stop-behind-steer"));
        assert.deepEqual(
          stopEffects.map((effect) => `${effect.request.type}:${effect.status}`),
          ["provider-turn.interrupt:pending"],
        );
        const next = yield* outbox.claimNext({ workerId: "stop-behind-steer-worker" });
        assert.equal(
          Option.getOrUndefined(next)?.request.type,
          "provider-turn.interrupt",
          "Stop waited behind a steer the provider had not answered",
        );
      }).pipe(Effect.provide(layerLive));
    }),
  );
});

// Jones coverage from the Jones version of orchestration-v2/ThreadManagementService.test.ts. Upstream pruned that suite
// in 597f909ce78f; the cases here assert Jones behavior.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream
   pruned; migrate them to Story before adding cases. */
describe.concurrent("ThreadManagementService waits and recovery (597f909c sync)", () => {
  const unexpectedCorePort = () =>
    Effect.die(new Error("Unexpected remote command port in thread management fixture."));
  const unusedCorePorts: Pick<
    Orchestrator.OrchestratorV2Shape,
    "remoteSendReceipts" | "followUpCommandOwner" | "recoverUsageLimitObligations"
  > = {
    recoverUsageLimitObligations: Effect.void,
    remoteSendReceipts: {
      available: Effect.succeed(false),
      lookup: unexpectedCorePort,
      withSendCommit: unexpectedCorePort,
      pruneBefore: unexpectedCorePort,
      guardPreparation: unexpectedCorePort,
    },
    followUpCommandOwner: {
      inParentTransaction: unexpectedCorePort,
      assertParentCaller: unexpectedCorePort,
      dispatch: unexpectedCorePort,
    },
  };

  const layerReceiptsTest = CommandReceiptStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
  );

  const _layerDispatchChokepointTest =
    (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
      ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("thread:thread-management:chokepoint"),
                  projectId: ProjectId.make("project:thread-management:chokepoint"),
                  deletedAt: null,
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex_work"),
                    model: "test",
                  },
                },
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(settingsLayer),
        Layer.provideMerge(layerReceiptsTest),
      );

  it.effect(
    "waitForThread without runId skips a queued run cancelled while an earlier run is active",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:thread-management:wait-cancelled-queued");
        const threadId = ThreadId.make("thread:thread-management:wait-cancelled-queued");
        const activeRunId = RunId.make("run:thread-management:wait-cancelled-queued:1");
        const cancelledRunId = RunId.make("run:thread-management:wait-cancelled-queued:2");
        let subscribed = yield* Deferred.make<void>();
        const cancellationRead = yield* Deferred.make<void>();
        const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
        let runs = [
          {
            id: activeRunId,
            ordinal: 1,
            status: "running" as OrchestrationV2Run["status"],
            startedAt: at(0),
            completedAt: null as DateTime.Utc | null,
          },
          {
            id: cancelledRunId,
            ordinal: 2,
            status: "queued" as OrchestrationV2Run["status"],
            startedAt: null,
            completedAt: null as DateTime.Utc | null,
          },
        ];
        const layerTest = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts,
              getThreadEventSequence: () => Effect.succeed(0),
              restartContinuationPending: () => Effect.succeed(false),
              awaitRestartContinuation: () => Effect.never,
              streamStoredEventsFrom: (input) =>
                input?.eventType === "run.updated"
                  ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(Stream.fromQueue(events)),
                    )
                  : Stream.never,
              getThreadRecords: () =>
                Effect.gen(function* () {
                  const snapshot = runs;
                  if (snapshot[1]?.status === "cancelled" && snapshot[0]?.status === "running") {
                    yield* Deferred.succeed(cancellationRead, undefined);
                  }
                  return {
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs: snapshot,
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        );
        const service = yield* ThreadManagementService.ThreadManagementService.pipe(
          Effect.provide(layerTest),
        );

        const whileQueued = yield* service
          .waitForThread({ projectId, threadId, timeoutMs: 60 * 60 * 1_000 })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        runs = [runs[0]!, { ...runs[1]!, status: "cancelled", completedAt: at(1) }];
        yield* Queue.offer(events, {
          sequence: 1,
          event: { type: "run.updated", threadId, payload: runs[1] },
        } as unknown as OrchestrationV2StoredEvent);
        yield* Deferred.await(cancellationRead);
        runs = [{ ...runs[0]!, status: "completed", completedAt: at(2) }, runs[1]!];
        yield* Queue.offer(events, {
          sequence: 2,
          event: { type: "run.updated", threadId, payload: runs[0] },
        } as unknown as OrchestrationV2StoredEvent);
        expect(yield* Fiber.join(whileQueued)).toMatchObject({
          timedOut: false,
          run: { id: activeRunId, status: "completed" },
        });

        subscribed = yield* Deferred.make<void>();
        runs = [{ ...runs[0]!, status: "running", completedAt: null }, runs[1]!];
        const afterCancel = yield* service
          .waitForThread({ projectId, threadId, timeoutMs: 60 * 60 * 1_000 })
          .pipe(Effect.forkChild);
        yield* Effect.race(Deferred.await(subscribed), Fiber.await(afterCancel));
        expect(yield* Deferred.isDone(subscribed)).toBe(true);
        runs = [{ ...runs[0]!, status: "completed", completedAt: at(2) }, runs[1]!];
        yield* Queue.offer(events, {
          sequence: 3,
          event: { type: "run.updated", threadId, payload: runs[0] },
        } as unknown as OrchestrationV2StoredEvent);
        expect(yield* Fiber.join(afterCancel)).toMatchObject({
          timedOut: false,
          run: { id: activeRunId, status: "completed" },
        });

        const afterCompleted = yield* service.waitForThread({
          projectId,
          threadId,
          timeoutMs: 60 * 60 * 1_000,
        });
        expect(afterCompleted).toMatchObject({
          timedOut: false,
          run: { id: activeRunId, status: "completed" },
        });
      }),
  );

  it.effect.each([
    "unrelated-active",
    "unrelated-terminal",
    "steered-wake",
    "owned-nested-wake",
    "nested-wake-finishes-during-settlement",
  ] as const)("wait attributes a linked result to the requested run with %s", (scenario) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:linked-result");
      const threadId = ThreadId.make("thread:thread-management:linked-result");
      const original = RunId.make("run:linked-result:original");
      const unrelated = RunId.make("run:linked-result:unrelated");
      const wake = RunId.make("run:linked-result:wake");
      const wakeMessage = MessageId.make("message:linked-result:wake");
      const at = DateTime.makeUnsafe(1000);
      const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"]) => ({
        id,
        ordinal,
        status,
        userMessageId: id === wake ? wakeMessage : MessageId.make(`message:${id}`),
        rootNodeId: `node:${id.replace("run:", "")}`,
        startedAt: at,
        completedAt: status === "completed" ? at : null,
      });
      const alreadyHasWake = scenario === "owned-nested-wake";
      const laterWake = scenario === "nested-wake-finishes-during-settlement";
      const runs = [
        run(original, 1, "completed"),
        ...(alreadyHasWake ? [run(wake, 2, "completed")] : []),
        run(unrelated, 3, scenario === "unrelated-active" ? "running" : "completed"),
      ];
      const ownedMessage = {
        id: wakeMessage,
        runId: wake,
        role: "user",
        delegatedCompletion: { parentRunId: original },
      };
      const records = {
        thread: { id: threadId, projectId, deletedAt: null },
        runs,
        attempts: [],
        messages: alreadyHasWake
          ? [ownedMessage]
          : scenario === "steered-wake"
            ? [{ ...ownedMessage, runId: unrelated }]
            : [],
        subagents: [],
        providerThreads: [],
        nodes: [],
        runtimeRequests: laterWake
          ? [
              {
                id: RuntimeRequestId.make("request:linked-result"),
                nodeId: "node:linked-result:original",
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "live" },
              },
            ]
          : [],
      } as unknown as OrchestrationV2ThreadProjection;
      const whenSettled = () =>
        laterWake
          ? {
              ...records,
              runtimeRequests: [],
              runs: [...records.runs, run(wake, 2, "completed") as OrchestrationV2Run],
              messages: [
                ...records.messages,
                ownedMessage as OrchestrationV2ThreadProjection["messages"][number],
              ],
            }
          : records;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            delegatedWaitState: (_thread, { subagents }) =>
              Effect.succeed({ subagents, limitedRunIds: new Set<RunId>() }),
            recoveredQuestionPending: () => Effect.succeed(false),
            linkedDelegatedTaskState: (_thread, root, options) =>
              Effect.sync(() => {
                const snapshot = whenSettled();
                const owned = linkedDelegatedRuns(snapshot, root);
                return {
                  resultRun: options.selectResult
                    ? delegatedTaskResultRun(owned, snapshot.messages, new Set())
                    : undefined,
                  questions: options.observeBlockingQuestions
                    ? { requests: [], resumeToken: "[]" }
                    : undefined,
                };
              }),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: () => Effect.succeed(records),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(yield* Layer.build(layerTest)),
      );
      const wait = {
        projectId,
        threadId,
        runId: original,
        timeoutMs: 1000,
        untilDelegatedWorkSettled: true,
      };
      const result = yield* service.waitForThread({
        ...wait,
        delegatedResultForRunId: original,
        observeBlockingQuestions: laterWake,
      });
      expect(result).toMatchObject({
        timedOut: false,
        resultForRunId: original,
        resultRun: { id: alreadyHasWake || laterWake ? wake : original, status: "completed" },
      });
      if (laterWake) {
        expect(result.blockingQuestions).toEqual({ requests: [], resumeToken: "[]" });
        expect(result.observationChanged).toBe(false);
      }
      if (scenario === "unrelated-terminal") {
        expect(yield* service.waitForThread(wait)).toMatchObject({ resultRun: { id: unrelated } });
      }
    }),
  );

  it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
      const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
      const runId = RunId.make("run:thread-management:wait-rolled-back");
      const rolledBack = {
        id: runId,
        ordinal: 1,
        status: "rolled_back",
        startedAt: DateTime.makeUnsafe(0),
        completedAt: DateTime.makeUnsafe(1_000),
      } as unknown as OrchestrationV2Run;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            delegatedWaitState: (_thread, { subagents }) =>
              Effect.succeed({ subagents, limitedRunIds: new Set<RunId>() }),
            recoveredQuestionPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [rolledBack],
                messages: [],
                subagents: [],
                providerThreads: [],
                runtimeRequests: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(yield* Layer.build(layerTest)),
      );
      const fiber = yield* service
        .waitForThread({
          projectId,
          threadId,
          runId,
          timeoutMs: 60_000,
          untilDelegatedWorkSettled: true,
        })
        .pipe(Effect.forkChild);
      // Nothing will ever run there again, so a wait still open runs out here.
      yield* TestClock.adjust(Duration.millis(60_000));
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({
        timedOut: false,
        run: { id: runId, status: "rolled_back" },
        resultRun: { id: runId, status: "rolled_back" },
      });
    }),
  );

  it.effect("waitForThread waits for output only from a run that was asked for one", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-output");
      const threadId = ThreadId.make("thread:thread-management:wait-output");
      const askedRunId = RunId.make("run:thread-management:wait-output:asked");
      const plainRunId = RunId.make("run:thread-management:wait-output:plain");
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [
                  { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                  { id: plainRunId, status: "completed" },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const wait = (runId: RunId) =>
        service
          .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
          .pipe(Effect.forkChild);
      const asked = yield* wait(askedRunId);
      const plain = yield* wait(plainRunId);
      yield* TestClock.adjust(Duration.millis(60_000));

      // A later turn may still submit the result the first run owes.
      expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
      // Nothing can submit one for a run that never asked, so its end is the answer.
      expect(yield* Fiber.join(plain)).toMatchObject({
        timedOut: false,
        run: { id: plainRunId, status: "completed" },
      });
    }),
  );

  it.effect("waitForThread returns the cut run once its continuation is declined", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-declined");
      const threadId = ThreadId.make("thread:thread-management:wait-declined");
      const runId = RunId.make("run:thread-management:wait-declined");
      const subscribed = yield* Deferred.make<void>();
      const declined = yield* Deferred.make<void>();
      let pending = true;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(pending),
            awaitRestartContinuation: () => Deferred.await(declined),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status: "cancelled" }],
                // A cancelled run's message is read to follow a send it moved; this one stayed.
                messages: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const fiber = yield* service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      pending = false;
      yield* Deferred.succeed(declined, undefined);
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
    }),
  );

  // The agent reads a message steered in after it asked to settle and ends on a question.

  it.effect(
    "admits two transcript exports at a time and frees a slot on failure or interruption",
    () =>
      Effect.gen(function* () {
        const started = yield* Queue.unbounded<string>();
        const gates = new Map(
          ["a", "b", "c", "d", "e", "f"].map((id) => [
            id,
            Deferred.makeUnsafe<void, Orchestrator.OrchestratorV2Error>(),
          ]),
        );
        const layerTest = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts,
              getTranscriptByteFloor: () => Effect.succeed(0),
              getThreadSnapshot: (threadId) =>
                Queue.offer(started, threadId).pipe(
                  Effect.andThen(Deferred.await(gates.get(threadId)!)),
                  Effect.as({
                    schemaVersion: 1,
                    snapshotSequence: 1,
                    projection: {
                      thread: { id: threadId, title: threadId },
                      updatedAt: DateTime.makeUnsafe(0),
                      visibleTurnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection,
                  }),
                ),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        );

        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const exportThread = (id: string) =>
            threads.getThreadTranscript(ThreadId.make(id)).pipe(
              Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
              }),
              Effect.forkChild({ startImmediately: true }),
            );
          const a = yield* exportThread("a");
          const b = yield* exportThread("b");
          const c = yield* exportThread("c");
          const d = yield* exportThread("d");
          const e = yield* exportThread("e");
          const f = yield* exportThread("f");
          expect(yield* Queue.takeAll(started)).toEqual(["a", "b"]);

          yield* Fiber.interrupt(c);
          yield* Deferred.fail(
            gates.get("a")!,
            new Orchestrator.OrchestratorProjectionError({
              threadId: ThreadId.make("a"),
              cause: "",
            }),
          );
          expect(yield* Queue.take(started)).toBe("d");
          yield* Fiber.interrupt(b);
          expect(yield* Queue.take(started)).toBe("e");
          yield* Deferred.succeed(gates.get("d")!, undefined);
          expect(yield* Queue.take(started)).toBe("f");
          yield* Deferred.succeed(gates.get("e")!, undefined);
          yield* Deferred.succeed(gates.get("f")!, undefined);

          expect((yield* Fiber.await(a))._tag).toBe("Failure");
          expect((yield* Fiber.join(d)).threadId).toBe("d");
          expect((yield* Fiber.join(e)).threadId).toBe("e");
          expect((yield* Fiber.join(f)).threadId).toBe("f");
          expect(yield* Queue.size(started)).toBe(0);
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
