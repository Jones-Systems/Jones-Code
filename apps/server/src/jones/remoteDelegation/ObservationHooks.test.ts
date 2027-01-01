/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RemoteTaskObservation } from "@t3tools/contracts/jones/remoteTaskObservation";
import type {
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import migration from "../persistence/Migrations/121_JonesRemoteTaskObservations.ts";
import * as ObservationHooks from "./ObservationHooks.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const parentThreadId = ThreadId.make("thread:observation-parent");
const taskId = NodeId.make("task:observation-child");
const observation: RemoteTaskObservation = {
  schemaVersion: "t3.remote-task-observation/v1",
  environmentId: EnvironmentId.make("environment:remote"),
  threadId: ThreadId.make("thread:remote"),
  originalRunId: RunId.make("run:remote"),
  blockingQuestions: {
    resumeToken: "question-1",
    requests: [
      { requestId: RuntimeRequestId.make("request:remote"), runId: RunId.make("run:remote") },
    ],
  },
};
const input = { parentThreadId, taskId, observation };
const task: OrchestrationV2Subagent = {
  id: taskId,
  threadId: parentThreadId,
  runId: RunId.make("run:parent"),
  parentNodeId: NodeId.make("node:parent"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("remote"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  remoteChild: {
    environmentId: observation.environmentId,
    threadId: observation.threadId,
    runId: observation.originalRunId,
    label: "Remote",
  },
  nativeTaskRef: null,
  prompt: "Inspect the fixture",
  title: null,
  model: "fixture",
  status: "running",
  result: null,
  startedAt: DateTime.makeUnsafe(0),
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
};

const compiledIs1 = Schema.is(EventSink.EventSinkWriteError);

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const parent = yield* Ref.make<OrchestrationV2ThreadProjection>({
    ...idleThreadProjection(liveThreadShell(parentThreadId)),
    subagents: [task],
  });
  const missingParent = yield* Ref.make(false);
  const failSignal = yield* Ref.make(false);
  const beforeLock = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const signals = yield* Ref.make(0);
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
  const refuseNoticeFor = yield* Ref.make<NodeId | undefined>(undefined);
  const dispatch = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    const refused = yield* Ref.get(refuseNoticeFor);
    if (
      refused !== undefined &&
      command.type === "message.dispatch" &&
      command.text.includes(refused)
    )
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The parent refused the saved question notice.",
      });
    yield* Ref.update(commands, (seen) => [...seen, command]);
  });
  const dependencies = Layer.mergeAll(
    layerIdAllocatorWithRandom,
    Layer.effect(
      ThreadCommandExecutor.ThreadCommandExecutor,
      Effect.gen(function* () {
        const executor = yield* ThreadCommandExecutor.make;
        return {
          ...executor,
          withLock: (id, effect) =>
            Ref.getAndSet(beforeLock, Effect.void).pipe(
              Effect.flatten,
              Effect.andThen(executor.withLock(id, effect)),
            ),
        };
      }),
    ),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadRecords: () =>
        Ref.get(missingParent).pipe(
          Effect.flatMap((missing) =>
            missing
              ? Effect.fail(
                  new ProjectionStore.ProjectionStoreThreadNotFoundError({
                    threadId: parentThreadId,
                  }),
                )
              : Ref.get(parent),
          ),
        ),
    }),
    Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      write: ({ events }) =>
        Effect.gen(function* () {
          const rows = yield* sql<{
            signal_pending: number;
          }>`SELECT signal_pending FROM jones_remote_task_observations`;
          expect(rows[0]?.signal_pending).toBe(1);
          expect(events[0]).toMatchObject({
            type: "subagent.updated",
            threadId: parentThreadId,
            payload: task,
          });
          if (yield* Ref.get(failSignal))
            return yield* new EventSink.EventSinkWriteError({ eventCount: events.length });
          yield* Ref.update(signals, (count) => count + 1);
          return [];
        }).pipe(
          Effect.mapError((cause) =>
            compiledIs1(cause)
              ? cause
              : new EventSink.EventSinkWriteError({ eventCount: events.length, cause }),
          ),
        ),
    }),
  );
  const context = yield* Layer.build(dependencies);
  const build = ObservationHooks.make(dispatch).pipe(Effect.provide(context));
  return {
    sql,
    parent,
    missingParent,
    failSignal,
    beforeLock,
    signals,
    commands,
    refuseNoticeFor,
    build,
    hooks: yield* build,
  };
});
const database = NodeSqliteClient.layer({ filename: ":memory:" });

it.effect(
  "recovers a committed observation after signaling fails and reuses the notice identity",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* migration;
        const f = yield* fixture;
        yield* Ref.set(f.failSignal, true);
        expect((yield* f.hooks.observeRemoteTask(input).pipe(Effect.result))._tag).toBe("Failure");
        expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toEqual(
          observation,
        );
        yield* Ref.set(f.failSignal, false);
        const restarted = yield* f.build;
        yield* restarted.recoverRemoteTaskQuestions;
        yield* restarted.recoverRemoteTaskQuestions;
        const commands = yield* Ref.get(f.commands);
        expect(commands).toHaveLength(2);
        expect(commands[0]?.commandId).toBe(commands[1]?.commandId);
        expect(commands[0]).toMatchObject({
          type: "message.dispatch",
          threadId: parentThreadId,
          notification: { source: { kind: "delegated_task", taskIds: [taskId] } },
        });
        if (commands[0]?.type !== "message.dispatch")
          throw new Error("Expected a parent question notice");
        expect(commands[0].text).toContain(
          `environmentId ${observation.environmentId}, threadId ${observation.threadId}, requestId request:remote`,
        );
        expect(commands[0].text).toContain("t3_pending_request action respond");
        expect(commands[0].senderThreadId).toBeUndefined();
        expect(yield* Ref.get(f.signals)).toBe(1);
        expect(
          (yield* f.sql<{
            signal_pending: number;
          }>`SELECT signal_pending FROM jones_remote_task_observations`)[0]?.signal_pending,
        ).toBe(0);
        yield* restarted.observeRemoteTask(input);
        expect(yield* Ref.get(f.signals)).toBe(1);
      }),
    ).pipe(Effect.provide(database)),
);

it.effect("startup recovery signals only the latest saved observation under the parent lock", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      const f = yield* fixture;
      yield* Ref.set(f.failSignal, true);
      expect((yield* f.hooks.observeRemoteTask(input).pipe(Effect.result))._tag).toBe("Failure");
      yield* Ref.set(f.failSignal, false);
      const scanned = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(
        f.beforeLock,
        Deferred.succeed(scanned, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const restarted = yield* f.build;
      const recovering = yield* restarted.recoverRemoteTaskQuestions.pipe(Effect.forkScoped);
      yield* Deferred.await(scanned);
      const newer: RemoteTaskObservation = {
        ...observation,
        blockingQuestions: {
          resumeToken: "question-2",
          requests: [
            { requestId: RuntimeRequestId.make("request:new"), runId: observation.originalRunId },
          ],
        },
      };
      yield* f.hooks.observeRemoteTask({ ...input, observation: newer });
      yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(recovering);
      for (let pass = 0; pass < 2; pass++) {
        expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toEqual(newer);
        expect(yield* Ref.get(f.signals)).toBe(1);
        expect(yield* f.sql`SELECT signal_pending FROM jones_remote_task_observations`).toEqual([
          { signal_pending: 0 },
        ]);
        const commands = yield* Ref.get(f.commands);
        // The fixture collects dispatch attempts; identical command IDs share one durable receipt.
        expect(new Set(commands.map((command) => command.commandId)).size).toBe(1);
        for (const command of commands)
          expect(command).toMatchObject({
            type: "message.dispatch",
            text: expect.stringContaining("request:new"),
          });
        if (pass === 0) yield* restarted.recoverRemoteTaskQuestions;
      }
    }),
  ).pipe(Effect.provide(database)),
);

it.effect.each(["resolved", "cancelled", "interrupted"] as const)(
  "cancels a queued remote question notice after %s and does not reopen a stopped task",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* migration;
        const f = yield* fixture;
        yield* f.hooks.observeRemoteTask(input);
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        const notice = (yield* Ref.get(f.commands))[0];
        if (notice?.type !== "message.dispatch")
          throw new Error("Expected a parent question notice");
        const queuedRunId = RunId.make("run:queued-notice");
        yield* Ref.update(f.parent, (parent) => ({
          ...parent,
          runs: [
            {
              id: queuedRunId,
              status: "queued",
              userMessageId: notice.messageId,
            } as OrchestrationV2Run,
          ],
          subagents:
            outcome === "resolved"
              ? parent.subagents
              : [{ ...task, status: outcome, result: "Stopped." }],
        }));
        if (outcome === "resolved") {
          yield* f.hooks.observeRemoteTask({
            ...input,
            observation: {
              ...observation,
              blockingQuestions: { resumeToken: "cleared", requests: [] },
            },
          });
        } else {
          yield* f.hooks.observeRemoteTask(input);
          expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toBeUndefined();
          expect(yield* Ref.get(f.signals)).toBe(1);
        }
        const restarted = yield* f.build;
        yield* restarted.recoverRemoteTaskQuestions;
        const commands = yield* Ref.get(f.commands);
        expect(commands.filter((command) => command.type === "message.dispatch")).toHaveLength(1);
        expect(commands[1]).toMatchObject({
          type: "queued-run.cancel",
          threadId: parentThreadId,
          runId: queuedRunId,
        });
        expect(
          (yield* f.sql<{
            notices_json: string;
          }>`SELECT notices_json FROM jones_remote_task_observations`)[0]?.notices_json,
        ).toBe("[]");
      }),
    ).pipe(Effect.provide(database)),
);

it.effect(
  "requires storage for a new observation and sees a table installed after construction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toBeUndefined();
        const missing = yield* f.hooks.observeRemoteTask(input).pipe(Effect.flip);
        expect(missing.code).toBe("orchestration_error");
        expect(yield* Ref.get(f.signals)).toBe(0);
        yield* migration;
        yield* f.hooks.observeRemoteTask(input);
        expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toEqual(
          observation,
        );
      }),
    ).pipe(Effect.provide(database)),
);

it.effect("reports storage and decode failures without publishing a successful observation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      const f = yield* fixture;
      yield* f.sql`CREATE TRIGGER jones_test_observation_refusal BEFORE INSERT ON jones_remote_task_observations BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
      expect((yield* f.hooks.observeRemoteTask(input).pipe(Effect.flip)).code).toBe(
        "orchestration_error",
      );
      expect(yield* Ref.get(f.signals)).toBe(0);
      yield* f.sql`DROP TRIGGER jones_test_observation_refusal`;
      yield* f.hooks.observeRemoteTask(input);
      yield* f.sql`UPDATE jones_remote_task_observations SET observation_json = '{invalid'`;
      expect(
        (yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId).pipe(Effect.flip)).code,
      ).toBe("orchestration_error");
      expect((yield* f.hooks.recoverRemoteTaskQuestions.pipe(Effect.flip)).code).toBe(
        "orchestration_error",
      );
      expect(yield* Ref.get(f.commands)).toEqual([]);
    }),
  ).pipe(Effect.provide(database)),
);

it.effect("ignores orphaned sidecar rows and mismatched remote bindings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      const f = yield* fixture;
      yield* f.hooks.observeRemoteTask({
        ...input,
        observation: { ...observation, originalRunId: RunId.make("run:other") },
      });
      expect(yield* Ref.get(f.signals)).toBe(0);
      yield* f.hooks.observeRemoteTask(input);
      yield* Ref.set(f.missingParent, true);
      expect(yield* f.hooks.readRemoteTaskObservation(parentThreadId, taskId)).toBeUndefined();
      yield* f.hooks.recoverRemoteTaskQuestions;
      expect(yield* Ref.get(f.commands)).toEqual([]);
    }),
  ).pipe(Effect.provide(database)),
);

const day = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-11-10T12:00:00.000Z");
const endedTask = (id: string, daysAgo: number): OrchestrationV2Subagent => ({
  ...task,
  id: NodeId.make(id),
  status: "completed",
  result: "Done.",
  completedAt: DateTime.makeUnsafe(now - daysAgo * day),
  updatedAt: DateTime.makeUnsafe(now - daysAgo * day),
});
const insertRow = (
  f: { readonly sql: SqlClient.SqlClient },
  id: string,
  signalPending: 0 | 1,
  notices = "[]",
) =>
  f.sql`INSERT INTO jones_remote_task_observations (parent_thread_id, task_id, observation_json, notices_json, signal_pending)
    VALUES (${parentThreadId}, ${id}, ${JSON.stringify(observation)}, ${notices}, ${signalPending})`;
const rowIds = (f: { readonly sql: SqlClient.SqlClient }) =>
  f.sql<{
    task_id: string;
  }>`SELECT task_id FROM jones_remote_task_observations ORDER BY task_id`.pipe(
    Effect.map((rows) => rows.map((row) => row.task_id)),
  );

it.effect("a refused saved question leaves later tasks' questions recoverable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      const f = yield* fixture;
      const first = NodeId.make("task:first");
      const second = NodeId.make("task:second");
      yield* Ref.update(f.parent, (parent) => ({
        ...parent,
        subagents: [first, second].map((id) => ({ ...task, id })),
      }));
      yield* insertRow(f, first, 0);
      yield* insertRow(f, second, 0);
      yield* Ref.set(f.refuseNoticeFor, first);
      expect((yield* f.hooks.recoverRemoteTaskQuestions.pipe(Effect.flip)).code).toBe(
        "orchestration_error",
      );
      expect(dispatched(yield* Ref.get(f.commands)).map((notice) => notice.text)).toEqual([
        expect.stringContaining(second),
      ]);
      expect(yield* rowIds(f)).toEqual([first, second]);
    }),
  ).pipe(Effect.provide(database)),
);

it.effect(
  "startup recovery deletes the drained row of a task that ended before the retention cutoff and skips the rest",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* migration;
        yield* TestClock.setTime(now);
        const f = yield* fixture;
        yield* Ref.update(f.parent, (parent) => ({
          ...parent,
          subagents: [
            endedTask("task:ended-old", 60),
            endedTask("task:ended-recent", 10),
            { ...task, id: NodeId.make("task:still-open") },
          ],
        }));
        for (const id of ["task:ended-old", "task:ended-recent", "task:still-open", "task:absent"])
          yield* insertRow(f, id, 0);
        yield* f.hooks.recoverRemoteTaskQuestions;
        // Ended and past the window: gone. Ended inside it, still open, or not in the
        // projection at all: kept.
        expect(yield* rowIds(f)).toEqual(["task:absent", "task:ended-recent", "task:still-open"]);
        const commands = yield* Ref.get(f.commands);
        // Only the open task is reconciled; ended tasks with nothing owed cause no work.
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({
          type: "message.dispatch",
          notification: { source: { kind: "delegated_task", taskIds: ["task:still-open"] } },
        });
      }),
    ).pipe(Effect.provide(database)),
);

it.effect("keeps an ended task's row until its owed notices are reconciled, then prunes it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      yield* TestClock.setTime(now);
      const f = yield* fixture;
      yield* Ref.update(f.parent, (parent) => ({
        ...parent,
        subagents: [endedTask("task:ended-old", 60)],
      }));
      yield* insertRow(
        f,
        "task:ended-old",
        0,
        JSON.stringify(observation.blockingQuestions.requests),
      );
      yield* f.hooks.recoverRemoteTaskQuestions;
      expect(yield* rowIds(f)).toEqual(["task:ended-old"]);
      expect(
        (yield* f.sql<{
          notices_json: string;
        }>`SELECT notices_json FROM jones_remote_task_observations`)[0]?.notices_json,
      ).toBe("[]");
      yield* f.hooks.recoverRemoteTaskQuestions;
      expect(yield* rowIds(f)).toEqual([]);
      expect(yield* Ref.get(f.commands)).toEqual([]);
    }),
  ).pipe(Effect.provide(database)),
);

it.effect("never deletes a row whose parent thread cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      yield* TestClock.setTime(now);
      const f = yield* fixture;
      yield* insertRow(f, "task:ended-old", 0);
      yield* Ref.set(f.missingParent, true);
      yield* f.hooks.recoverRemoteTaskQuestions;
      expect(yield* rowIds(f)).toEqual(["task:ended-old"]);
    }),
  ).pipe(Effect.provide(database)),
);

it.effect("prunes every drained ended row of a parent in one startup pass", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* migration;
      yield* TestClock.setTime(now);
      const f = yield* fixture;
      const ids = Array.from(
        { length: 25 },
        (_, index) => `task:ended-${String(index).padStart(2, "0")}`,
      );
      yield* Ref.update(f.parent, (parent) => ({
        ...parent,
        subagents: ids.map((id) => endedTask(id, 90)),
      }));
      for (const id of ids) yield* insertRow(f, id, 0);
      yield* f.hooks.recoverRemoteTaskQuestions;
      expect(yield* rowIds(f)).toEqual([]);
    }),
  ).pipe(Effect.provide(database)),
);

const attentionOnly = (
  attention: NonNullable<RemoteTaskObservation["blockingQuestions"]["attention"]>,
): RemoteTaskObservation => ({
  ...observation,
  blockingQuestions: { resumeToken: "attention", requests: [], attention },
});
const dispatched = (commands: ReadonlyArray<OrchestrationV2ServerCommand>) =>
  commands.flatMap((command) => (command.type === "message.dispatch" ? [command] : []));

it.effect(
  "tells the delegating thread about a question asked without suspending the turn, once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* migration;
        const f = yield* fixture;
        const asked = attentionOnly({
          messageRequests: [
            { requestId: RuntimeRequestId.make("request:asked"), runId: RunId.make("run:remote") },
          ],
        });
        yield* f.hooks.observeRemoteTask({ ...input, observation: asked });
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        const notices = dispatched(yield* Ref.get(f.commands));
        expect(notices).toHaveLength(2);
        expect(notices[0]?.commandId).toBe(notices[1]?.commandId);
        expect(notices[0]?.text).toContain("asked a question");
        expect(notices[0]?.text).toContain(
          "The task can finish before you answer. Answering can start a follow-up task.",
        );
        expect(notices[0]?.text).not.toContain("its result waits for the answer");
        expect(notices[0]?.text).toContain(
          `environmentId ${observation.environmentId}, threadId ${observation.threadId}, requestId request:asked`,
        );
        expect(notices[0]?.notification?.summary).toBe("Remote delegated task has a question");
        expect(ObservationHooks.remoteNotices(asked).map((notice) => notice.kind)).toEqual([
          "message",
        ]);
        // Answered: the queued wake is withdrawn like a live question's.
        const queuedRunId = RunId.make("run:queued-asked");
        yield* Ref.update(f.parent, (parent) => ({
          ...parent,
          runs: [
            {
              id: queuedRunId,
              status: "queued",
              userMessageId: notices[0]!.messageId,
            } as OrchestrationV2Run,
          ],
        }));
        yield* f.hooks.observeRemoteTask({
          ...input,
          observation: {
            ...observation,
            blockingQuestions: { resumeToken: "cleared", requests: [] },
          },
        });
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        expect((yield* Ref.get(f.commands)).at(-1)).toMatchObject({
          type: "queued-run.cancel",
          runId: queuedRunId,
        });
      }),
    ).pipe(Effect.provide(database)),
);

it.effect(
  "tells the delegating thread that a remote goal stopped, and again when it stops again",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* migration;
        const f = yield* fixture;
        const stopped = (run: string) =>
          attentionOnly({
            messageRequests: [],
            goal: { status: "blocked", runId: RunId.make(run) },
          });
        yield* f.hooks.observeRemoteTask({ ...input, observation: stopped("run:remote") });
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        const [first] = dispatched(yield* Ref.get(f.commands));
        expect(first?.text).toContain("its goal is blocked");
        expect(first?.text).toContain("will not continue on its own");
        expect(first?.text).toContain("t3_thread_read");
        expect(first?.notification).toMatchObject({
          source: { kind: "delegated_task", taskIds: [taskId] },
          summary: "Remote delegated task's goal is blocked",
        });
        // Resumed, then stopped after another run: a distinct notice, not a deduplicated one.
        yield* f.hooks.observeRemoteTask({
          ...input,
          observation: {
            ...observation,
            blockingQuestions: { resumeToken: "cleared", requests: [] },
          },
        });
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        yield* f.hooks.observeRemoteTask({ ...input, observation: stopped("run:remote-2") });
        yield* f.hooks.reconcileRemoteTaskQuestions(parentThreadId, taskId);
        const notices = dispatched(yield* Ref.get(f.commands));
        expect(notices).toHaveLength(2);
        expect(notices[1]?.commandId).not.toBe(first?.commandId);
      }),
    ).pipe(Effect.provide(database)),
);

it("reports an open question in place of the stopped goal it explains", () => {
  const both = attentionOnly({
    messageRequests: [
      { requestId: RuntimeRequestId.make("request:asked"), runId: RunId.make("run:remote") },
    ],
    goal: { status: "paused", runId: RunId.make("run:remote") },
  });
  expect(ObservationHooks.remoteNotices(both).map((notice) => notice.kind)).toEqual(["message"]);
  expect(ObservationHooks.remoteNotices(observation).map((notice) => notice.kind)).toEqual([
    "live",
  ]);
  expect(ObservationHooks.remoteNotices(undefined)).toEqual([]);
});
