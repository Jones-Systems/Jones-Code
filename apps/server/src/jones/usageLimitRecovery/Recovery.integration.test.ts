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
  ThreadId,
  type ProviderReplayEntry,
} from "@t3tools/contracts";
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
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import {
  layerWithRegistryAndServices,
  makeReplayServerConfig,
} from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../../orchestration-v2/testkit/ReplayRuntimeInstructions.ts";
import {
  CLAUDE_MODEL_SELECTION,
  SIMPLE_PROMPT,
} from "../../orchestration-v2/testkit/fixtures/shared.ts";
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
    new URL(
      "../../orchestration-v2/testkit/fixtures/usage_limit/claude_transcript.ndjson",
      import.meta.url,
    ),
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
            excludeTitleGeneration: true,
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
            excludeTitleGeneration: true,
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
