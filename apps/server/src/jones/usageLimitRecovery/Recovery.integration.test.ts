import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run, ProviderReplayEntry } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { latestRootProviderFailureItem } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import {
  layerWithRegistryAndServices,
  makeReplayServerConfig,
} from "../../../testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../../../testkit/ReplayRuntimeInstructions.ts";
import { CLAUDE_MODEL_SELECTION, SIMPLE_PROMPT } from "../../../testkit/fixtures/shared.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeUsageLimitRecoveryStore } from "./Store.ts";

const threadId = ThreadId.make("thread:durable-claude-recovery");
const startedAt = DateTime.makeUnsafe("2026-11-30T12:00:00Z");
const resetAt = DateTime.add(startedAt, { minutes: 1 });
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const noDaemon = { runEffectWorker: false } as const;

const makeRuntime = Effect.fnUntraced(function* (knownReset: boolean, reopens = false) {
  const harness = ClaudeOrchestratorReplayHarness;
  const recorded = yield* readProviderReplayTranscript(
    new URL("../../../testkit/fixtures/usage_limit/claude_transcript.ndjson", import.meta.url),
  );
  const transcript = yield* harness.decodeTranscript(
    materializeReplayTranscriptRuntimeInstructions(
      {
        ...recorded,
        entries: recorded.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> =>
          knownReset && entry.type === "emit_inbound" && entry.label === "assistant"
            ? [
                {
                  type: "emit_inbound",
                  label: "synthetic-seven-day-limit",
                  frame: {
                    type: "rate_limit_event",
                    uuid: "f2b68012-ecac-4ce8-ae93-1f2985506681",
                    session_id: recorded.metadata?.nativeSessionId,
                    rate_limit_info: {
                      status: "rejected",
                      rateLimitType: "seven_day",
                      resetsAt: DateTime.toEpochMillis(resetAt) / 1000,
                    },
                  },
                },
                entry,
              ]
            : [entry],
        ),
      },
      { driver: harness.driver, model: CLAUDE_MODEL_SELECTION.model },
    ),
  );
  const cwd = yield* checkpointWorkspace("durable-claude-recovery");
  const restart = reopens ? makeClaudeRestartReplayHarness(transcript) : null;
  return {
    cwd,
    scenario: { name: "durable-claude-recovery", runtimePolicyOverride: { cwd } },
    registry: (restart?.harness ?? harness).makeProviderAdapterRegistryLayer(transcript),
    assertReplayComplete: restart?.assertComplete ?? Effect.void,
  };
});

const exhaustClaude = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly autoResume: boolean;
  readonly remote?: boolean;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({ autoResumeLimitedThreads: input.autoResume });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:durable-claude-recovery"),
    threadId,
    projectId: ProjectId.make("project:durable-claude-recovery"),
    title: "Durable Claude recovery",
    createdBy: input.remote ? "agent" : "user",
    creationSource: input.remote ? "mcp" : "web",
    modelSelection: CLAUDE_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.cwd,
    ...(input.remote
      ? {
          delegatedFrom: {
            environmentId: EnvironmentId.make("unlinked-test-environment"),
            threadId: ThreadId.make("remote-parent"),
            title: "Remote parent",
          },
        }
      : {}),
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send:durable-claude-recovery"),
    messageId: MessageId.make("message:durable-claude-recovery"),
    threadId,
    text: SIMPLE_PROMPT,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  yield* worker.drain();
  yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
    Stream.filter(({ event }) => event.type === "run.updated" && event.payload.status === "failed"),
    Stream.runHead,
  );
  const projection = yield* orchestrator.getThreadProjection(threadId);
  assert.lengthOf(projection.runs, 1);
  const failed = projection.runs[0]!;
  const error = latestRootProviderFailureItem(failed, projection.turnItems);
  if (error == null) throw new Error("Claude did not publish an attributed failure");
  assert.equal(failed.status, "failed");
  assert.equal(error.failure.class, "usage_limit");
  return { failed, error };
});

const readRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* makeUsageLimitRecoveryStore(sql).getOpenForThread(threadId);
});

// Run the real worker's registered sweep to completion on demand.
const captureSweep = Effect.fnUntraced(function* (beforeDeadlineDispatch = Effect.void) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registered = yield* Deferred.make<Effect.Effect<void>>();
  const register: Scheduler.Scheduler["Service"]["register"] = (name, work) =>
    Effect.gen(function* () {
      assert.equal(name, "usage-limit-recovery");
      const context = yield* Effect.context<Effect.Services<typeof work>>();
      yield* Deferred.succeed(registered, work.pipe(Effect.provideContext(context), Effect.orDie));
    });
  yield* Layer.build(
    UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Scheduler.Scheduler, { register }),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            ...threads,
            dispatch: (command, ...args) =>
              command.type === "message.dispatch" &&
              command.usageLimitContinuationOfRunId !== undefined
                ? beforeDeadlineDispatch.pipe(Effect.andThen(threads.dispatch(command, ...args)))
                : threads.dispatch(command, ...args),
          }),
        ),
      ),
    ),
  );
  return yield* Deferred.await(registered);
});

const assertSettlementHeld = Effect.fnUntraced(function* (label: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const commandId = CommandId.make(`settle:${label}`);
  const rejection = yield* orchestrator
    .dispatch({ type: "thread.auto-settle", commandId, threadId, snapshotAt: yield* DateTime.now })
    .pipe(Effect.flip);
  assert.match(userFacingDispatchErrorMessage(rejection) ?? "", /usage-limit recovery/i);
  assert.isEmpty(yield* outbox.listByCommandId(commandId));
  assert.isNull((yield* orchestrator.getThreadRecords(threadId, [])).thread.settledAt);
});

const startEffects = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  return (yield* outbox.listByThreadId(threadId)).flatMap(({ request }) =>
    request.type === "provider-turn.start" ? [request.runId] : [],
  );
});

it.effect.each([
  {
    label: "unknown reset on a linked delegate",
    knownReset: false,
    autoResume: true,
    remote: true,
  },
  { label: "disabled automatic recovery", knownReset: true, autoResume: false, remote: false },
])("persists Claude exhaustion and vetoes settlement across restart with $label", (input) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt));
    const { cwd, scenario, registry, assertReplayComplete } = yield* makeRuntime(
      input.knownReset,
      true,
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-usage-limit-recovery-" });
    const databaseLayer = Sqlite.layerFromPath(path.join(directory, "state.sqlite")).pipe(
      Layer.provide(platform),
    );
    const serverConfig = yield* makeReplayServerConfig(scenario.name);
    const options = {
      ...noDaemon,
      databaseLayer,
      serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, serverConfig),
    };
    const failed = yield* Effect.gen(function* () {
      const { failed, error } = yield* exhaustClaude({ cwd, ...input });
      const recovery = yield* readRecovery;
      assert.isNotNull(recovery);
      expect(recovery).toMatchObject({
        runId: failed.id,
        attemptId: failed.activeAttemptId,
        rootNodeId: failed.rootNodeId,
        evidenceId: error.id,
        providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
        driverKind: "claudeAgent",
        failureCode: "api_error_429",
        resetAt: input.knownReset ? DateTime.formatIso(resetAt) : null,
        state: "held",
      });
      yield* assertSettlementHeld("before-first-sweep");
      return failed;
    }).pipe(Effect.provide(layerWithRegistryAndServices(scenario, registry, options)));

    yield* Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ autoResumeLimitedThreads: input.autoResume });
      assert.equal((yield* readRecovery)?.runId, failed.id);
      yield* assertSettlementHeld("after-restart-before-first-sweep");
      const sweep = yield* captureSweep();
      yield* TestClock.setTime(DateTime.toEpochMillis(resetAt));
      yield* sweep;
      yield* assertSettlementHeld("after-first-sweep");
      const recovery = yield* readRecovery;
      assert.equal(recovery?.state, "held");
      assert.equal(recovery?.reason, input.knownReset ? "auto_resume_disabled" : "unknown_reset");
      assert.deepEqual(yield* startEffects, [failed.id]);
    }).pipe(Effect.provide(layerWithRegistryAndServices(scenario, registry, options)));
    yield* assertReplayComplete;
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect.each([
  "duplicate deadlines",
  "manual continuation",
  "native successor",
  "Stop",
  "disarm",
] as const)("admits at most one successor at the deadline with %s", (competitor) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt));
    const { cwd, scenario, registry } = yield* makeRuntime(true);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { failed } = yield* exhaustClaude({ cwd, autoResume: true });
      const deadlineReady = yield* Deferred.make<void>();
      const allowDeadline = yield* Deferred.make<void>();
      const sweep = yield* captureSweep(
        competitor === "duplicate deadlines"
          ? Effect.void
          : Deferred.succeed(deadlineReady, undefined).pipe(
              Effect.andThen(Deferred.await(allowDeadline)),
            ),
      );
      yield* sweep;
      expect(yield* readRecovery).toMatchObject({ state: "waiting_reset", successorRunId: null });
      yield* assertSettlementHeld("after-arming");
      assert.deepEqual(yield* startEffects, [failed.id]);
      const manualId = CommandId.make("manual:durable-claude-recovery");
      yield* TestClock.setTime(DateTime.toEpochMillis(resetAt));
      yield* assertSettlementHeld("at-deadline");
      if (competitor === "duplicate deadlines") {
        const duplicate = yield* captureSweep();
        yield* Effect.all([sweep, duplicate], { concurrency: "unbounded" });
      } else {
        // Let the worker select the due recovery, then commit the competing action before its send.
        const deadline = yield* sweep.pipe(Effect.forkScoped);
        const ready = yield* Effect.raceFirst(
          Deferred.await(deadlineReady).pipe(Effect.as(true)),
          Fiber.await(deadline).pipe(Effect.as(false)),
        );
        assert.isTrue(ready, "the deadline worker should reach the dispatch boundary");
        if (competitor === "manual continuation") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: manualId,
            messageId: MessageId.make("manual:durable-claude-recovery"),
            threadId,
            manualContinuationOfRunId: failed.id,
            text: "",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
        } else if (competitor === "native successor") {
          const projection = yield* orchestrator.getThreadRecords(threadId, [
            "attempts",
            "providerTurns",
          ]);
          const attempt = projection.attempts.find((entry) => entry.id === failed.activeAttemptId);
          const originalTurn = projection.providerTurns.find(
            (entry) => entry.id === attempt?.providerTurnId,
          );
          if (attempt === undefined || originalTurn?.nativeTurnRef == null)
            throw new Error("The Claude failure should retain its original native turn.");
          const sink = yield* EventSink.EventSinkV2;
          const providerTurnId = ProviderTurnId.make("provider-turn:native-successor");
          const observedAt = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                type: "provider-turn.updated",
                id: EventId.make("native-successor:turn"),
                threadId,
                runId: failed.id,
                occurredAt: observedAt,
                payload: {
                  ...originalTurn,
                  id: providerTurnId,
                  ordinal: originalTurn.ordinal + 1,
                  nativeTurnRef: { ...originalTurn.nativeTurnRef, nativeId: "native-successor" },
                  status: "running",
                  startedAt: observedAt,
                  completedAt: null,
                },
              },
              {
                type: "run-attempt.updated",
                id: EventId.make("native-successor:attempt"),
                threadId,
                runId: failed.id,
                occurredAt: observedAt,
                payload: { ...attempt, providerTurnId, status: "running", completedAt: null },
              },
            ],
          });
        } else if (competitor === "Stop") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:durable-claude-recovery"),
            threadId,
          });
        } else {
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("disarm:durable-claude-recovery"),
            threadId,
            limitRecovery: {
              runId: failed.id,
              resetAt: DateTime.formatIso(resetAt),
              autoResume: false,
            },
          });
        }
        yield* Deferred.succeed(allowDeadline, undefined);
        yield* Fiber.join(deadline);
      }
      yield* TestClock.adjust("5 seconds");
      yield* sweep;

      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.equal(runs[0]?.status, "failed");
      if (competitor === "Stop" || competitor === "disarm" || competitor === "native successor") {
        assert.lengthOf(runs, 1);
        assert.deepEqual(yield* startEffects, [failed.id]);
        const recovery = yield* readRecovery;
        if (competitor === "native successor") assert.isNull(recovery?.successorRunId);
        else assert.equal(recovery?.reason, competitor === "Stop" ? "stopped" : "disarmed");
      } else {
        assert.lengthOf(runs, 2);
        const successor = runs[1]!;
        assert.sameMembers(yield* startEffects, [failed.id, successor.id]);
        const recovery = yield* readRecovery;
        expect(recovery).toMatchObject({ successorRunId: successor.id, state: "admitted" });
        if (competitor === "manual continuation") assert.equal(recovery?.commandId, manualId);
      }
    }).pipe(Effect.provide(layerWithRegistryAndServices(scenario, registry, noDaemon)));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect.each([false, true])(
  "reopens the admitted start with original offer uncertainty set to %s",
  (claimedBeforeRestart) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(startedAt));
      const { cwd, scenario, registry, assertReplayComplete } = yield* makeRuntime(true, true);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-recovery-offer-" });
      const databaseLayer = Sqlite.layerFromPath(path.join(directory, "state.sqlite")).pipe(
        Layer.provide(platform),
      );
      const serverConfig = yield* makeReplayServerConfig(scenario.name);
      const options = {
        ...noDaemon,
        databaseLayer,
        serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, serverConfig),
      };
      const admitted = yield* Effect.gen(function* () {
        const { failed } = yield* exhaustClaude({ cwd, autoResume: true });
        const sweep = yield* captureSweep();
        yield* sweep;
        yield* TestClock.setTime(DateTime.toEpochMillis(resetAt));
        yield* sweep;
        const row = yield* readRecovery;
        if (row?.successorRunId == null || row.commandId === null)
          throw new Error("The deadline did not admit its successor.");
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effectId = `effect:${row.commandId}:provider-turn.start:${row.successorRunId}`;
        if (claimedBeforeRestart) {
          // The failed run captures its rollback checkpoint first, ahead of its successor.
          const capture = yield* outbox.claimNext({
            workerId: "checkpoint-worker",
            lane: "housekeeping",
          });
          expect(Option.getOrUndefined(capture)?.id).toBe(`effect:checkpoint.capture:${failed.id}`);
          expect(
            yield* outbox.succeed({
              effectId: capture.pipe(Option.getOrThrow).id,
              workerId: "checkpoint-worker",
            }),
          ).toBe(true);
          const claimed = yield* outbox.claimNext({
            workerId: "worker-lost-at-offer",
            lane: "turns",
          });
          expect(Option.getOrUndefined(claimed)?.id).toBe(effectId);
        }
        return { originalRun: failed.id, successor: row.successorRunId, effectId };
      }).pipe(Effect.provide(layerWithRegistryAndServices(scenario, registry, options)));

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.recoverUsageLimitObligations;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        expect(projection.runs.map((run) => run.id)).toEqual([
          admitted.originalRun,
          admitted.successor,
        ]);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const start = Option.getOrUndefined(yield* outbox.get(admitted.effectId));
        const sweep = yield* captureSweep();
        yield* sweep;
        const successorStarts = (yield* outbox.listByThreadId(threadId)).filter(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === admitted.successor,
        );
        const pending = successorStarts.filter((effect) => effect.status === "pending");
        expect((yield* readRecovery)?.successorRunId).toBe(admitted.successor);
        expect(start?.status).toBe("cancelled");
        if (claimedBeforeRestart) {
          expect(pending).toHaveLength(0);
          expect(successorStarts).toHaveLength(1);
          expect(start?.attemptCount).toBe(1);
          expect((yield* readRecovery)?.state).toBe("held");
        } else {
          expect(start?.attemptCount).toBe(0);
          expect(pending).toHaveLength(1);
          expect(pending[0]?.attemptCount).toBe(0);
          expect(successorStarts).toHaveLength(2);
        }
      }).pipe(
        Effect.provide(
          layerWithRegistryAndServices(scenario, registry, {
            ...options,
            recoverOnStartup: true,
          }),
        ),
      );
      yield* assertReplayComplete;
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

const otherAccount = {
  ...CLAUDE_MODEL_SELECTION,
  instanceId: ProviderInstanceId.make("claude-other-account"),
};

// The replay has one Claude instance; answer for a second account with the same adapter.
const withOtherAccount = <E, R>(
  registry: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2, E, R>,
) =>
  Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const base = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        ...base,
        get: (instanceId) =>
          instanceId === otherAccount.instanceId
            ? base
                .get(CLAUDE_MODEL_SELECTION.instanceId)
                .pipe(Effect.map((adapter) => ({ ...adapter, instanceId })))
            : base.get(instanceId),
        list: () =>
          base.list().pipe(Effect.map((instances) => [...instances, otherAccount.instanceId])),
      });
    }),
  ).pipe(Layer.provide(registry));

const sendMessage = Effect.fnUntraced(function* (label: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${label}`),
    messageId: MessageId.make(`message:${label}`),
    threadId,
    text: "Carry on.",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  return (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
});

// End a run through the real event sink; the replay cannot open a second session.
const endRun = Effect.fnUntraced(function* (
  run: OrchestrationV2Run,
  input: { readonly status?: "completed" | "failed"; readonly providerTurn?: false } = {},
) {
  const status = input.status ?? "completed";
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { attempts, providerTurns, turnItems } = yield* orchestrator.getThreadProjection(threadId);
  const attempt = attempts.find((entry) => entry.id === run.activeAttemptId)!;
  const firstTurn = providerTurns[0]!;
  const firstError = turnItems.find((item) => item.type === "error")!;
  const at = yield* DateTime.now;
  const providerTurnId =
    input.providerTurn === false ? null : ProviderTurnId.make(`provider-turn:${run.id}`);
  const event = (name: string) =>
    ({ id: EventId.make(`${run.id}:${name}`), threadId, runId: run.id, occurredAt: at }) as const;
  yield* sink.write({
    events: [
      ...(providerTurnId === null
        ? []
        : [
            {
              ...event("turn"),
              type: "provider-turn.updated" as const,
              payload: {
                ...firstTurn,
                id: providerTurnId,
                runAttemptId: attempt.id,
                nodeId: attempt.rootNodeId,
                ordinal: firstTurn.ordinal + run.ordinal,
                nativeTurnRef: { ...firstTurn.nativeTurnRef!, nativeId: run.id },
                status,
                startedAt: at,
                completedAt: at,
              },
            },
          ]),
      ...(status === "failed"
        ? [
            {
              ...event("error"),
              type: "turn-item.updated" as const,
              payload: {
                ...firstError,
                id: TurnItemId.make(`error:${run.id}`),
                runId: run.id,
                nodeId: run.rootNodeId,
                providerTurnId,
                updatedAt: at,
              },
            },
          ]
        : []),
      {
        ...event("attempt"),
        type: "run-attempt.updated",
        payload: { ...attempt, providerTurnId, status, startedAt: at, completedAt: at },
      },
      {
        ...event("run"),
        type: "run.updated",
        payload: { ...run, status, startedAt: at, completedAt: at },
      },
    ],
  });
});

const openRecoveries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* makeUsageLimitRecoveryStore(sql).listOpenForThread(threadId);
});

const assertSettles = Effect.fnUntraced(function* (latest: OrchestrationV2Run) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.settle",
    commandId: CommandId.make("settle:after-limit"),
    threadId,
    expectedLatestRunId: latest.id,
  });
  const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
  assert.equal(thread.settledOverride, "settled");
});

const withLimitedThread = <A, E, R>(
  autoResume: boolean,
  body: (failed: OrchestrationV2Run) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt));
    const { cwd, scenario, registry } = yield* makeRuntime(true);
    yield* Effect.gen(function* () {
      const { failed } = yield* exhaustClaude({ cwd, autoResume });
      yield* body(failed);
    }).pipe(
      Effect.provide(layerWithRegistryAndServices(scenario, withOtherAccount(registry), noDaemon)),
    );
  }).pipe(Effect.scoped, Effect.provide(platform));

const switchAccount = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "provider.switch",
    commandId: CommandId.make("switch:after-limit"),
    threadId,
    modelSelection: otherAccount,
  });
});

it.effect.each(["message", "Stop, then message", "account switch, then message"] as const)(
  "a completed run closes the recovery it overtook and lets the thread settle: %s",
  (how) =>
    withLimitedThread(false, () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        if (how === "Stop, then message")
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:after-limit"),
            threadId,
          });
        // Another account works before the first one's reset.
        if (how === "account switch, then message") yield* switchAccount;
        else yield* TestClock.setTime(DateTime.toEpochMillis(resetAt) + 60_000);
        const next = yield* sendMessage("after-limit");
        if (how === "account switch, then message")
          assert.equal(next.providerInstanceId, otherAccount.instanceId);
        assert.lengthOf(yield* openRecoveries, 1, "an unfinished run proves nothing");
        yield* endRun(next);
        assert.isEmpty(yield* openRecoveries);
        yield* assertSettles(next);
      }),
    ),
);

it.effect("a message that completes before the reset replaces the scheduled resume", () =>
  withLimitedThread(true, (failed) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sweep = yield* captureSweep();
      yield* sweep;
      expect(yield* openRecoveries).toMatchObject([{ state: "waiting_reset" }]);
      const next = yield* sendMessage("before-reset");
      expect(yield* openRecoveries).toMatchObject([{ state: "waiting_reset" }]);
      yield* endRun(next);
      assert.isEmpty(yield* openRecoveries);
      yield* TestClock.setTime(DateTime.toEpochMillis(resetAt) + 5_000);
      yield* sweep;
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.id),
        [failed.id, next.id],
      );
    }),
  ),
);

it.effect("a run that never reached the provider leaves the recovery open", () =>
  withLimitedThread(false, () =>
    Effect.gen(function* () {
      const next = yield* sendMessage("sign-out");
      yield* endRun(next, { providerTurn: false });
      assert.lengthOf(yield* openRecoveries, 1);
      yield* assertSettlementHeld("after-local-run");
    }),
  ),
);

it.effect("a completed run closes every recovery left by repeated limits", () =>
  withLimitedThread(false, () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("10 seconds");
      yield* endRun(yield* sendMessage("limited-again"), { status: "failed" });
      assert.lengthOf(yield* openRecoveries, 2);
      yield* TestClock.setTime(DateTime.toEpochMillis(resetAt) + 60_000);
      const next = yield* sendMessage("after-both");
      yield* endRun(next);
      assert.isEmpty(yield* openRecoveries);
      yield* assertSettles(next);
    }),
  ),
);

it.effect("a message still queued for the limited account keeps the recovery open", () =>
  withLimitedThread(false, (failed) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* switchAccount;
      const next = yield* sendMessage("other-account");
      const at = yield* DateTime.now;
      const queued = {
        ...failed,
        id: RunId.make("run:queued-for-limited-account"),
        ordinal: next.ordinal + 1,
        userMessageId: MessageId.make("message:queued-for-limited-account"),
        activeAttemptId: null,
        rootNodeId: null,
        status: "queued" as const,
        requestedAt: at,
        startedAt: null,
        completedAt: null,
      };
      const shared = { threadId, runId: queued.id, occurredAt: at } as const;
      yield* sink.write({
        events: [
          { ...shared, id: EventId.make("queued:created"), type: "run.created", payload: queued },
        ],
      });
      yield* endRun(next);
      assert.lengthOf(yield* openRecoveries, 1);
      yield* sink.write({
        events: [
          {
            ...shared,
            id: EventId.make("queued:cancelled"),
            type: "run.updated",
            payload: { ...queued, status: "cancelled", completedAt: at },
          },
        ],
      });
      assert.isEmpty(yield* openRecoveries);
    }),
  ),
);

it.effect("a goal paused after its resume was admitted does not outlive the completed resume", () =>
  withLimitedThread(true, () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sweep = yield* captureSweep();
      yield* sweep;
      yield* TestClock.setTime(DateTime.toEpochMillis(resetAt));
      yield* sweep;
      const [admitted] = yield* openRecoveries;
      assert.equal(admitted?.state, "admitted");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const successor = projection.runs.find((run) => run.id === admitted?.successorRunId)!;
      const providerThread = projection.providerThreads.find(
        (row) => row.id === admitted?.providerThreadId,
      )!;
      const at = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("goal:paused"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...providerThread,
              goal: { objective: "Finish the work", status: "paused" },
              updatedAt: at,
            },
          },
        ],
      });
      expect(yield* openRecoveries).toMatchObject([{ state: "held", reason: "goal_paused" }]);
      // Still due: nothing may close it before the admitted resume ends.
      yield* orchestrator.recoverUsageLimitObligations;
      assert.lengthOf(yield* openRecoveries, 1);
      yield* endRun(successor);
      // The same reconciliation the live terminal reaction runs.
      yield* orchestrator.recoverUsageLimitObligations;
      assert.isEmpty(yield* openRecoveries);
      yield* assertSettles(successor);
    }),
  ),
);

it.effect("startup closes a recovery an earlier build left behind a completed run", () =>
  withLimitedThread(false, () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      yield* orchestrator.recoverUsageLimitObligations;
      assert.lengthOf(yield* openRecoveries, 1, "the limit still blocks the thread");
      const next = yield* sendMessage("earlier-build");
      yield* endRun(next);
      yield* sql`UPDATE jones_usage_limit_recoveries SET state = 'held',
        reason = 'auto_resume_disabled', disposition_evidence_id = NULL`;
      yield* assertSettlementHeld("stuck");
      yield* orchestrator.recoverUsageLimitObligations;
      assert.isEmpty(yield* openRecoveries);
      yield* assertSettles(next);
    }),
  ),
);

it.effect.each([
  ["orchestration_v2_projection_threads", "failed"],
  ["orchestration_v2_projection_runs", "failed"],
  ["orchestration_v2_projection_runs", "cancelled"],
] as const)("startup restores other limits past a damaged row in %s (%s run)", ([broken, status]) =>
  withLimitedThread(false, () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      for (const [table, id] of [
        ["orchestration_v2_projection_threads", "thread_id"],
        ["orchestration_v2_projection_runs", "run_id"],
        ["orchestration_v2_projection_turn_items", "turn_item_id"],
      ] as const) {
        yield* sql`CREATE TEMP TABLE damaged AS SELECT * FROM ${sql(table)}`;
        if (id !== "thread_id") yield* sql`UPDATE damaged SET ${sql(id)} = 'damaged:' || ${sql(id)}`;
        if (id === "run_id") yield* sql`UPDATE damaged SET status = ${status}`;
        if (table === broken) yield* sql`UPDATE damaged SET payload_json = '{broken'`;
        yield* sql`UPDATE damaged SET thread_id = 'thread:damaged'`;
        yield* sql`INSERT INTO ${sql(table)} SELECT * FROM damaged`;
        yield* sql`DROP TABLE damaged`;
      }
      yield* sql`DELETE FROM jones_usage_limit_recoveries`;
      yield* orchestrator.recoverUsageLimitObligations;
      assert.lengthOf(yield* openRecoveries, 1);
    }),
  ),
);
