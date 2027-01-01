// Jones coverage from the Jones version of orchestration-v2/RestartContinuation.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream deleted;
   migrate them to Story before adding cases. */
import { assert, it } from "@effect/vitest";
import { WORK_MODE_SENTINEL } from "@t3tools/shared/jones/workMode";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerSettings from "../../serverSettings.ts";
import {
  restartContinuationRun,
  continueRestartedRun,
} from "../../orchestration-v2/RestartContinuation.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRuntimeRecovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import type { RecordedServerCommand } from "../../orchestration-v2/RecordedTypes.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

// Continuation reads the accepted dispatch's events; these fixtures only inspect the command.
const acceptedWithoutRun = { sequence: 1, storedEvents: [] } as const;

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");
const scratchProjectId = ProjectId.make("project:scratch");
const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it.effect.each(["starting", "running"] as const)(
  "recovers only the prepared continuation after another crash without a recorded turn (%s)",
  (status) =>
    Effect.gen(function* () {
      const projection = makeProjection();
      // A prepared continuation can recover before start. A running row without
      // its provider turn leaves the native outcome unknown.
      const stored = {
        ...projection,
        runs: [
          {
            ...projection.runs[0]!,
            status,
            startedAt: status === "starting" ? null : now,
            restartContinuationOfRunId: RunId.make("run:previous-crash"),
          },
        ],
        providerThreads: [
          {
            ...projection.providerThreads[0]!,
            status: status === "starting" ? ("idle" as const) : ("active" as const),
          },
        ],
        providerSessions: [
          {
            ...projection.providerSessions[0]!,
            status: status === "starting" ? ("stopped" as const) : ("running" as const),
          },
        ],
        providerTurns: [],
      };
      assert.equal(
        restartContinuationRun(stored, now)?.id,
        status === "starting" ? runId : undefined,
      );
      const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              endDeletedThreadProviderWork: Effect.void,
              getRuntimeRecoveryProjection: () => Effect.succeed(stored),
              getRun: (_, id) => Effect.succeed(stored.runs.find((run) => run.id === id)),
              getThreadRecords: () => Effect.succeed(stored),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              supersededTerminalTrace: SupersededTerminalTrace.make(),
              commitCommand: (input) =>
                Effect.sync(() => {
                  commits.push(input);
                  return { committed: true, cancelledEffectCount: 0 } as never;
                }),
            }),
            layerIdAllocator,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              get: () => Effect.succeedNone,
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      yield* recovery.reconcile("startup");
      assert.deepEqual(
        commits.flatMap((commit) => commit.effects.map((effect) => effect.request)),
        status === "starting"
          ? [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }]
          : [],
      );
    }),
);

it("does not continue settled root runs with restart-cancelled background work", () => {
  const projection = makeProjection();
  const settled = {
    ...projection,
    runs: [
      {
        ...projection.runs[0]!,
        status: "completed" as const,
        restartCancelledBackgroundWork: [{ kind: "shell" as const, label: "sleep 25" }],
      },
    ],
    providerThreads: [{ ...projection.providerThreads[0]!, status: "idle" as const }],
    providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" as const }],
    providerTurns: [],
  };
  for (const projectId of [scratchProjectId, projection.thread.projectId])
    for (const status of ["completed", "waiting"] as const)
      assert.isUndefined(
        restartContinuationRun(
          {
            ...settled,
            thread: { ...settled.thread, projectId },
            runs: [{ ...settled.runs[0]!, status }],
          },
          now,
        ),
      );
});

it.effect.each(["completed", "waiting", "cancelled"] as const)(
  "wakes a %s run whose awaited monitor the restart cancelled, with the note as its prompt",
  (status) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const work = [
        { kind: "monitor" as const, label: "Watch CI run 42", awaited: true as const },
        { kind: "shell" as const, label: "vp run dev" },
      ];
      const projection = {
        ...base,
        runs: [{ ...base.runs[0]!, status, restartCancelledBackgroundWork: work }],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      } as unknown as OrchestrationV2ThreadProjection;
      const commands: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0][] = [];
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                commands.push(command);
                return Effect.succeed(acceptedWithoutRun);
              },
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      assert.lengthOf(commands, 1);
      const command = commands[0]!;
      assert.equal(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.equal(command.restartContinuationOfRunId, runId);
      assert.include(command.text, "- monitor: Watch CI run 42");
      assert.include(command.text, "- shell: vp run dev");
    }),
);

it.effect.each([
  [false, undefined],
  [true, undefined],
  [false, true],
] as const)(
  "atomically records restart intent with cancellation when opt-in is %s and project override is %s",
  ([enabled, projectOverride]) =>
    Effect.gen(function* () {
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              continueThreadsAfterServerUpdate: enabled,
              projectSettingsOverrides:
                projectOverride === undefined
                  ? {}
                  : {
                      [ProjectId.make("restart-project")]: {
                        continueThreadsAfterServerUpdate: projectOverride,
                      },
                    },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              endDeletedThreadProviderWork: Effect.void,
              getRuntimeRecoveryProjection: () => Effect.succeed(makeProjection()),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              supersededTerminalTrace: SupersededTerminalTrace.make(),
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 1 } as never);
              },
            }),
            layerIdAllocator,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      yield* recovery.reconcile("startup");
      assert.isDefined(committed);
      assert.isTrue(
        committed!.events.some(
          (event) => event.type === "run.updated" && event.payload.status === "cancelled",
        ),
      );
      assert.lengthOf(committed!.effects, (projectOverride ?? enabled) ? 1 : 0);
      if (projectOverride ?? enabled)
        assert.deepEqual(committed!.effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 1,
        });
    }),
);

it.effect("lets a cut blocking delegate_task wake its parent like an async task", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const task = (id: string, completionWake: "settled_only" | "always", status: string) => ({
      id: NodeId.make(id),
      threadId,
      runId,
      origin: "app_owned",
      childThreadId: ThreadId.make(`thread:${id}`),
      driver,
      providerInstanceId: instanceId,
      completionWake,
      status,
    });
    const projection = {
      ...base,
      subagents: [
        task("task:waited", "settled_only", "running"),
        task("task:async", "always", "running"),
        task("task:finished", "settled_only", "completed"),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            commitCommand: (input) => {
              committed = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile("startup");
    const upgraded = (committed?.events ?? []).flatMap((event) =>
      event.type === "subagent.updated" ? [event.payload] : [],
    );
    assert.deepEqual(
      upgraded.map((row) => ({ id: row.id, completionWake: row.completionWake })),
      [{ id: NodeId.make("task:waited"), completionWake: "always" }],
    );
  }),
);

it.effect.each(["running", "waiting"])(
  "wakes a %s run to restart the native subagent it waited on",
  (status) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const item = (id: string, extra: Record<string, unknown>) => ({
        id,
        threadId,
        runId,
        nodeId: null,
        status: "running",
        ...extra,
      });
      const projection = {
        ...base,
        runs: [{ ...base.runs[0]!, status }],
        providerTurns: [
          { ...base.providerTurns[0]!, status: status === "waiting" ? "completed" : "running" },
        ],
        turnItems: [
          item("item:native", {
            type: "subagent",
            origin: "provider_native",
            providerThreadId: ProviderThreadId.make("provider-thread:child"),
            nativeItemRef: { driver, nativeId: "agent-1" },
            title: "Sleeper",
            childThreadId: ThreadId.make("thread:child"),
          }),
          item("item:shell", { type: "command_execution", providerThreadId, input: "ls" }),
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              endDeletedThreadProviderWork: Effect.void,
              getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              supersededTerminalTrace: SupersededTerminalTrace.make(),
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
              },
            }),
            layerIdAllocator,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () => Effect.succeed([]),
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      yield* recovery.reconcile("startup");
      const work = (committed?.events ?? []).flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );
      assert.deepEqual(work, [
        {
          runId,
          restartCancelledBackgroundWork: [
            { kind: "subagent", label: "Sleeper (id agent-1)", id: "item:native", runId },
            // An interrupted command joins the note already owed for the native subagent.
            { kind: "shell", label: "ls", id: "item:shell", runId },
          ],
        },
      ]);
      assert.deepEqual(
        committed?.effects.map((effect) => effect.request),
        [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 }],
      );
    }),
);

it.effect("prepares no continuation for background work another provider thread launched", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const claudeThreadId = ProviderThreadId.make("provider-thread:claude");
    const projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status: "completed" }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      turnItems: [
        {
          id: "turn-item:claude-subagent",
          runId: RunId.make("run:claude"),
          providerThreadId: claudeThreadId,
          type: "subagent",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    assert.lengthOf(writes, 0);
    const ownWork = {
      ...projection,
      turnItems: [{ ...projection.turnItems[0]!, providerThreadId }],
    } as OrchestrationV2ThreadProjection;
    const ownRecovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.succeed(ownWork),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* ownRecovery.prepareForShutdown;
    assert.lengthOf(writes, 1);
    assert.deepEqual(writes[0]!.effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: 0,
    });
  }),
);

const backgroundSubagent = {
  turnItem: {
    id: "turn-item:background-subagent",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "subagent",
    subagentId: "subagent:background",
    title: "Background reviewer",
    status: "running",
  },
  pendingBackgroundTasks: [],
  work: {
    kind: "subagent" as const,
    label: "Background reviewer",
    id: "turn-item:background-subagent",
  },
};
const devServer = {
  turnItem: {
    id: "turn-item:dev-server",
    runId,
    nodeId: null,
    providerThreadId,
    providerInstanceId: instanceId,
    type: "command_execution",
    input: "vp run dev",
    status: "running",
    nativeItemRef: { driver, nativeId: "sh_dev", strength: "strong" },
  },
  pendingBackgroundTasks: [{ taskId: "sh_dev", kind: "command", description: "vp run dev" }],
  work: { kind: "shell" as const, label: "vp run dev", id: "turn-item:dev-server" },
};
const awaitedBuild = {
  turnItem: {
    ...devServer.turnItem,
    id: "turn-item:awaited-build",
    input: "cargo build",
    nativeItemRef: { driver, nativeId: "sh_build", strength: "strong" },
  },
  pendingBackgroundTasks: [
    { taskId: "sh_build", kind: "command", description: "cargo build", awaited: true },
  ],
  work: {
    kind: "shell" as const,
    label: "cargo build",
    id: "turn-item:awaited-build",
    awaited: true as const,
  },
};

// Claude rosters key a shell by its SDK task id and point at the turn item through nativeItemId.
const awaitedTaskBuild = {
  ...awaitedBuild,
  pendingBackgroundTasks: [
    {
      taskId: "task-build",
      nativeItemId: "sh_build",
      kind: "command",
      description: "cargo build",
      awaited: true,
    },
  ],
};

const laterFollowUp = {
  id: RunId.make("run:follow-up"),
  ordinal: 2,
  activeAttemptId: RunAttemptId.make("attempt:follow-up"),
  userMessageId: MessageId.make("message:follow-up"),
};

it.effect.each([
  ["completed", scratchProjectId, backgroundSubagent, true, "none"],
  ["waiting", ProjectId.make("restart-project"), backgroundSubagent, true, "none"],
  ["completed", ProjectId.make("restart-project"), devServer, false, "none"],
  ["waiting", scratchProjectId, devServer, false, "none"],
  ["completed", ProjectId.make("restart-project"), awaitedBuild, true, "none"],
  ["completed", ProjectId.make("restart-project"), awaitedTaskBuild, true, "none"],
  ["completed", ProjectId.make("restart-project"), backgroundSubagent, true, "queued"],
  ["completed", ProjectId.make("restart-project"), backgroundSubagent, false, "running"],
] as const)(
  "cleans up background work of a $0 run in project $1 (wake $3, later follow-up $4)",
  ([status, projectId, background, wakes, followUp]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const projection = {
        ...base,
        thread: { ...base.thread, projectId },
        runs: [
          { ...base.runs[0]!, status },
          ...(followUp === "none"
            ? []
            : [
                {
                  ...base.runs[0]!,
                  ...laterFollowUp,
                  status: followUp,
                  startedAt: followUp === "queued" ? null : now,
                },
              ]),
        ],
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            pendingBackgroundTasks: background.pendingBackgroundTasks,
          },
        ],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
        turnItems: [background.turnItem],
        subagents:
          background === backgroundSubagent
            ? [
                {
                  id: "subagent:background",
                  runId,
                  origin: "provider_native",
                  driver,
                  providerInstanceId: instanceId,
                  status: "running",
                },
              ]
            : [],
      } as unknown as OrchestrationV2ThreadProjection;
      for (const trigger of ["startup", "shutdown"] as const) {
        const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
        const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
        const recovery = yield* ProviderRuntimeRecovery.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () => Effect.succeed([threadId]),
                endDeletedThreadProviderWork: Effect.void,
                getRuntimeRecoveryProjection: () => Effect.succeed(projection),
                getThreadRecords: () => Effect.succeed(projection),
                getMessagesById: () =>
                  Effect.succeed(
                    new Map([
                      [
                        laterFollowUp.userMessageId,
                        { id: laterFollowUp.userMessageId, createdBy: "user" } as never,
                      ],
                    ]),
                  ),
              }),
              Layer.mock(EventSink.EventSinkV2)({
                supersededTerminalTrace: SupersededTerminalTrace.make(),
                writeWithEffects: (input) =>
                  Effect.sync(() => {
                    writes.push(input);
                    return [];
                  }),
                commitCommand: (input) =>
                  Effect.sync(() => {
                    commits.push(input);
                    return { committed: true, cancelledEffectCount: 0 } as never;
                  }),
              }),
              layerIdAllocator,
              Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
                runRecoveryOnce: Effect.succeed(false),
              }),
              Layer.mock(EffectOutbox.EffectOutboxV2)({
                listByCommandId: () => Effect.succeed([]),
                reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
              }),
            ),
          ),
        );
        if (trigger === "shutdown") yield* recovery.prepareForShutdown;
        yield* recovery.reconcile(trigger);
        const recorded = [...writes.flatMap((write) => write.effects), ...commits[0]!.effects];
        assert.deepEqual(
          recorded.map((effect) => effect.request),
          wakes
            ? [
                {
                  type: "provider-runtime.continue",
                  sourceRunId: runId,
                  processLossCount: trigger === "shutdown" ? 0 : 1,
                },
              ]
            : [],
        );
        assert.lengthOf(commits, 1);
        const events = commits[0]!.events;
        assert.isTrue(
          events.some(
            (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
          ),
        );
        const note = events.find((event) => event.type === "run.background-work-cancelled");
        assert.equal(note?.runId, followUp === "running" ? laterFollowUp.id : runId);
        assert.deepEqual(note?.payload.restartCancelledBackgroundWork, [
          { ...background.work, runId },
        ]);
        if (status === "completed")
          assert.isFalse(
            events.some((event) => event.type === "run.updated" && event.runId === runId),
          );
      }
    }),
);

it.effect("does not cancel or resume a run that completes while shutdown intent commits", () =>
  Effect.gen(function* () {
    let projection = makeProjection();
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                assert.lengthOf(input.events, 0);
                assert.equal(input.effects[0]?.request.type, "provider-runtime.continue");
                projection = {
                  ...projection,
                  runs: [{ ...projection.runs[0]!, status: "completed" }],
                };
                return [];
              }),
            commitCommand: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    assert.isFalse(
      commits.some((commit) => commit.events.some((event) => event.type === "run.updated")),
    );
    let dispatched = false;
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: () =>
              Effect.sync(() => {
                dispatched = true;
                return {} as never;
              }),
          }),
        ),
      ),
    );
    assert.isFalse(dispatched);
  }),
);

const continuationDispatches = (
  projection: OrchestrationV2ThreadProjection,
  sourceRunId: RunId = runId,
) =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId, sourceRunId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return Effect.succeed(acceptedWithoutRun);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    return dispatches;
  });

it.effect.each([
  [3, "running"],
  [3, "completed"],
] as const)("persists recovery after count %s and %s work", ([previousCount, status]) =>
  Effect.gen(function* () {
    const base = makeProjection();
    const source = RunId.make("run:previous-loss");
    const projection = {
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status,
          restartContinuationOfRunId: source,
          requestedAt: DateTime.subtract(now, { minutes: 22 }),
        },
      ],
      providerTurns: [
        { ...base.providerTurns[0]!, status: status === "running" ? "running" : "completed" },
      ],
      turnItems: status === "running" ? [] : [backgroundSubagent.turnItem],
    } as unknown as OrchestrationV2ThreadProjection;
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getRun: (_, id) => Effect.succeed(projection.runs.find((run) => run.id === id)),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            commitCommand: (input) => {
              commits.push(input);
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: (id) => {
              return Effect.succeed(
                id === `effect:restart-continuation:${source}`
                  ? Option.some({
                      request: {
                        type: "provider-runtime.continue",
                        sourceRunId: source,
                        processLossCount: previousCount,
                      },
                    } as EffectOutbox.OrchestrationEffectV2)
                  : Option.none(),
              );
            },
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile("startup");
    assert.deepEqual(commits[0]?.effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: status === "running" ? previousCount + 1 : 1,
    });
  }),
);

const continuationTexts = (projection: OrchestrationV2ThreadProjection) =>
  continuationDispatches(projection).pipe(
    Effect.map((dispatches) => dispatches.map((command) => command.text)),
  );

const cutMidTurn = (extra: Record<string, unknown> = {}) => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
        ...extra,
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

it.effect("does not continue a cut /compact or /logout turn", () =>
  Effect.gen(function* () {
    for (const text of ["/compact", " /LOGOUT "]) {
      const texts = yield* continuationTexts({
        ...cutMidTurn(),
        messages: [{ id: MessageId.make("message:user"), text, attachments: [] }],
      } as unknown as OrchestrationV2ThreadProjection);
      assert.deepEqual(texts, [], text);
    }
    const texts = yield* continuationTexts({
      ...cutMidTurn(),
      messages: [{ id: MessageId.make("message:user"), text: "/compact later", attachments: [] }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.lengthOf(texts, 1);
  }),
);

it.effect.each([
  { createdBy: "system", creationSource: "server", continues: false },
  { createdBy: "user", creationSource: "web", continues: true },
])("handles a cut sentinel turn from $createdBy without resuming Work", (origin) =>
  Effect.gen(function* () {
    const messageId = MessageId.make("work-mode:restart-refresh");
    const texts = yield* continuationTexts({
      ...cutMidTurn({ userMessageId: messageId }),
      messages: [
        {
          id: messageId,
          role: "user",
          text: "@@@@@",
          attachments: [],
          createdBy: origin.createdBy,
          creationSource: origin.creationSource,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.deepEqual(
      texts,
      origin.continues
        ? [
            "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
          ]
        : [],
    );
  }),
);

it.effect("tells a turn cut mid-way about the background work it lost", () =>
  Effect.gen(function* () {
    const texts = yield* continuationTexts(
      cutMidTurn({
        restartCancelledBackgroundWork: [{ kind: "subagent", label: "Background reviewer" }],
      }),
    );
    assert.lengthOf(texts, 1);
    assert.include(texts[0]!, "Background reviewer");
    assert.isTrue(
      texts[0]!.endsWith(
        "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
      ),
    );
  }),
);

it.effect("shows a continuation as a T3 Code notice whose detail is the prompt", () =>
  Effect.gen(function* () {
    const [resumed] = yield* continuationDispatches(cutMidTurn());
    assert.deepEqual(resumed?.notification, {
      source: { kind: "system" },
      outcome: "updated",
      summary: "T3 Code restarted and resumed this turn",
      detail:
        "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
    });
  }),
);

it.effect(
  "carries the note forward when its continuation was cut before reaching the provider",
  () =>
    Effect.gen(function* () {
      const base = makeProjection();
      const original = {
        ...base.runs[0]!,
        id: RunId.make("run:original"),
        status: "completed",
        activeAttemptId: RunAttemptId.make("attempt:original"),
        restartCancelledBackgroundWork: [{ kind: "shell", label: "sleep 25 && echo DONE" }],
      };
      const projection = {
        ...base,
        runs: [
          original,
          {
            ...base.runs[0]!,
            ordinal: 2,
            status: "cancelled",
            restartContinuationOfRunId: original.id,
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            runAttemptId: original.activeAttemptId,
            status: "completed",
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const texts = yield* continuationTexts(projection);
      assert.lengthOf(texts, 1);
      assert.include(texts[0]!, "sleep 25 && echo DONE");
      assert.notInclude(texts[0]!, "Continue where");
    }),
);

it.effect("prepares later threads' continuations when one thread fails", () =>
  Effect.gen(function* () {
    const brokenThreadId = ThreadId.make("thread:broken");
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([brokenThreadId, threadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: (id) =>
              id === brokenThreadId
                ? Effect.fail(
                    new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
                  )
                : Effect.succeed(makeProjection()),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    assert.deepEqual(
      writes.map((write) => write.effects[0]?.request),
      [{ type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 0 }],
    );
  }),
);

it.effect("prepares independent continuations together and waits for durable writes", () =>
  Effect.gen(function* () {
    const bothReading = yield* Deferred.make<void>();
    const bothWriting = yield* Deferred.make<void>();
    const committed = yield* Deferred.make<void>();
    let reads = 0;
    let writes = 0;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId, ThreadId.make("thread:second")]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () =>
              Effect.gen(function* () {
                if (++reads === 2) yield* Deferred.succeed(bothReading, undefined);
                yield* Deferred.await(bothReading);
                return makeProjection();
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
            writeWithEffects: () =>
              Effect.gen(function* () {
                if (++writes === 2) yield* Deferred.succeed(bothWriting, undefined);
                yield* Deferred.await(committed);
                return [];
              }),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    const fiber = yield* recovery.prepareForShutdown.pipe(Effect.forkChild);
    yield* Deferred.await(bothWriting);
    assert.equal(writes, 2);
    assert.isUndefined(fiber.pollUnsafe());
    yield* Deferred.succeed(committed, undefined);
    yield* Fiber.join(fiber);
  }),
);

it.effect("skips restart discovery when no project enables continuation", () =>
  Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.prepareForShutdown;
  }),
);

it.effect.each([false, true])(
  "recorded preference override %s preserves original source selection",
  (override) =>
    Effect.gen(function* () {
      const projection = cutMidTurn();
      // Thread management receives the recorded server command, as dispatch does.
      const commands: RecordedServerCommand[] = [];
      yield* continueRestartedRun({
        threadId,
        sourceRunId: runId,
        continueWithoutPreference: override,
        processLossCount: 1,
      }).pipe(
        Effect.provide(
          Layer.merge(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                commands.push(command);
                return Effect.succeed(acceptedWithoutRun);
              },
            }),
          ),
        ),
      );
      assert.lengthOf(commands, override ? 1 : 0);
      if (commands[0]?.type === "message.dispatch")
        assert.deepEqual(commands[0].modelSelection, projection.runs[0]!.modelSelection);
    }),
);

it.effect("restart continuation excludes a captured work-mode keep-warm source", () =>
  Effect.gen(function* () {
    const messageId = MessageId.make("work-mode:original");
    const cut = cutMidTurn({ userMessageId: messageId });
    // A complete projected keep-warm message with the server's exact provenance.
    const message: OrchestrationV2ThreadProjection["messages"][number] = {
      id: messageId,
      threadId,
      runId,
      nodeId: null,
      role: "user",
      createdBy: "system",
      creationSource: "server",
      text: WORK_MODE_SENTINEL,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };
    const projection: OrchestrationV2ThreadProjection = { ...cut, messages: [message] };
    assert.isEmpty(yield* continuationDispatches(projection));
    assert.lengthOf(
      yield* continuationDispatches({
        ...projection,
        messages: [{ ...message, text: "Continue the original work", createdBy: "user" }],
      }),
      1,
    );
  }),
);
