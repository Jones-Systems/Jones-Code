/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { DELEGATED_LAUNCH_LOOKUP_VERSION } from "./LaunchLookup.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { DELEGATED_LAUNCH_CANCELLATION_VERSION } from "./LaunchCancellation.ts";
import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Links from "../../peer/PeerLinks.ts";
import { LinkedRequestSentAtOverride } from "../peerTransport/LinkedRequestContext.ts";
import * as Lifecycle from "./Lifecycle.ts";
import * as Store from "./IntentStore.ts";
import { commandId, envelope, recordAcceptedAncestorStop } from "./RemoteDelegation.testkit.ts";
import { layerMemory as layer } from "../../persistence/Sqlite.ts";

const cancelId = CommandId.make(`${commandId}:test-cancel`);
const makeFixture = Effect.gen(function* () {
  const store = yield* Store.make;
  const sql = yield* SqlClient.SqlClient;
  const bound = yield* Deferred.make<void>();
  const taskId = derive.delegatedTaskNode({ commandId });
  let task: OrchestrationV2Subagent | undefined;
  let launches = 0;
  let remoteExecutions = 0;
  let held = false;
  let denied = false;
  let failDenialWrite = false;
  const denialWrite = yield* Deferred.make<void>();
  let unreachable = false;
  let observationSupported = true;
  let withdrawalStatus: "cancelled" | "denied" | "dispatching" | "dispatched" = "cancelled";
  let linkState: "original" | "missing" | "replaced" = "original";
  let launchFailure: OrchestratorMcpFailure | undefined;
  let failuresRemaining = Infinity;
  let probeFailure: OrchestratorMcpFailure | undefined;
  let lostAcknowledgement = false;
  let probes = 0;
  let observations = 0;
  let blockProbe = false;
  let holdRecovery = false;
  let blockReservationIndex = false;
  const reservationVisible = yield* Deferred.make<void>();
  const releaseReservation = yield* Deferred.make<void>();
  const probeEntered = yield* Deferred.make<void>();
  const probeRelease = yield* Deferred.make<void>();
  let activeLaunches = 0;
  let maxActiveLaunches = 0;
  const launchEntered = yield* Deferred.make<void>();
  const launchRelease = yield* Deferred.make<void>();
  const parked = yield* Deferred.make<void>();
  const releasePark = yield* Deferred.make<void>();
  const lookupEntered = yield* Deferred.make<void>();
  const releaseLookup = yield* Deferred.make<void>();
  let blockPark = false;
  let blockLookup = false;
  let shellOnly = false;
  let shellCancellation: "closed" | "unknown" | undefined;
  let blockLaunch = false;
  let settledAt: DateTime.Utc | null = null;
  let receipt: "absent" | "other" | undefined;
  let lookups = 0;
  let withdrawals = 0;
  const withdrew = yield* Deferred.make<void>();
  const keys: Array<string | undefined> = [];
  const notices = new Map<string, string>();
  const namespaces: Array<string> = [];
  const launchSentAts: Array<string | undefined> = [];
  const otherSentAts: Array<string | undefined> = [];
  const result = {
    threadId: ThreadId.make("remote:child"),
    runId: RunId.make("remote:run"),
    status: "running",
    modelSelection: envelope.launch.modelSelection,
    projectId: envelope.launch.projectId,
  } as Store.LaunchResult;
  const readProjection: ProjectionStoreV2["Service"]["getThreadRecords"] = () =>
    Effect.succeed({ subagents: task === undefined ? [] : [task] } as never);
  const dependencies = Layer.mergeAll(
    Layer.mock(Threads.ThreadManagementService)({
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "delegated_task.remote.request") {
            yield* sql`INSERT OR IGNORE INTO orchestration_command_receipts
              (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
              VALUES (${command.commandId}, 'thread', ${command.parentThreadId}, ${command.type}, '2026-10-21T00:00:00Z', 1, 'accepted', NULL)`.pipe(
              Effect.orDie,
            );
            task ??= {
              id: taskId,
              threadId: envelope.request.parentThreadId,
              runId: envelope.request.parentRunId,
              parentNodeId: envelope.request.parentNodeId,
              origin: "app_owned",
              driver: "remote",
              result: null,
              status: "running",
              childThreadId: null,
            } as OrchestrationV2Subagent;
            if (blockReservationIndex) {
              yield* Deferred.succeed(reservationVisible, undefined);
              yield* Deferred.await(releaseReservation);
            }
            return {
              sequence: 1,
              storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
            } as never;
          }
          if (command.type === "delegated_task.remote.hold") {
            if (task !== undefined && task.result === null)
              task = { ...task, status: "waiting", progress: command.progress };
          } else if (command.type === "message.dispatch") {
            notices.set(command.commandId, command.text);
            if (command.commandId.endsWith(":reconciliation-notice")) {
              yield* Deferred.succeed(parked, undefined);
              if (blockPark) yield* Deferred.await(releasePark);
            }
          } else if (command.type === "delegated_task.remote.bind") {
            if (task === undefined) return yield* Effect.die("No reservation");
            task = {
              ...task,
              remoteChild: {
                ...command.remoteChild,
                ...(task.result === null ? {} : { stoppedThere: false }),
              },
            };
          } else if (command.type === "delegated_task.remote.complete") {
            if (failDenialWrite && command.commandId.endsWith(":denied")) {
              yield* Deferred.succeed(denialWrite, undefined);
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "Synthetic local denial write failure.",
              });
            }
            if (task !== undefined && task.result === null)
              task = { ...task, result: command.result, status: command.status };
          } else return yield* Effect.die("Unexpected command");
          return { sequence: 2, storedEvents: [] } as never;
        }),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { settledAt },
          subagents: task === undefined ? [] : [task],
        } as never),
      getCommandReceipt: () => Effect.succeedNone,
    }),
    Layer.mock(Links.PeerLinks)({
      currentGeneration: () =>
        Effect.sync(() =>
          linkState === "missing"
            ? Option.none()
            : Option.some(
                linkState === "original" ? envelope.linkGeneration! : "replacement-generation",
              ),
        ),
      get: () =>
        Effect.sync(() =>
          linkState === "missing"
            ? Option.none()
            : Option.some({
                environmentId: envelope.environmentId,
                linkedAt: DateTime.makeUnsafe(
                  linkState === "replaced" ? "2026-10-22T00:00:00.000Z" : envelope.linkedAt,
                ),
              } as never),
        ),
    }),
    Layer.mock(Forwarding.PeerForwarding)({
      readThread: () =>
        Effect.succeed({
          thread: { threadId: result.threadId, projectId: result.projectId },
          items: [
            {
              type: "user_message",
              sourceThreadId: result.threadId,
              messageId: result.threadId,
              runId: result.runId,
            },
          ],
        } as never),
      call: (scope, tool, _environmentId, input, options) =>
        Effect.gen(function* () {
          const sentAt = yield* LinkedRequestSentAtOverride;
          if (tool.name === "t3_thread_launch") launchSentAts.push(sentAt);
          else otherSentAts.push(sentAt);
          if (tool.name === "orchestrator_capabilities") {
            probes++;
            if (blockProbe) {
              yield* Deferred.succeed(probeEntered, undefined);
              yield* Deferred.await(probeRelease);
            }
            if (probeFailure !== undefined) return yield* probeFailure;
            return {
              features: observationSupported
                ? {
                    remoteTaskObservationVersion: "t3.remote-task-observation/v1",
                    delegatedLaunchCancellationVersion: DELEGATED_LAUNCH_CANCELLATION_VERSION,
                    delegatedLaunchLookupVersion: DELEGATED_LAUNCH_LOOKUP_VERSION,
                  }
                : {},
            } as never;
          }
          if (tool.name === "t3_remote_admission_cancel") {
            withdrawals++;
            yield* Deferred.succeed(withdrew, undefined);
            assert.deepEqual<unknown>(input, { id: "held-1", bindingDigest: "a".repeat(64) });
            if (unreachable)
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic unreachable",
              });
            return {
              id: "held-1",
              bindingDigest: "a".repeat(64),
              // The withdrawal adapter now returns authenticated, binding-verified
              // existing states. It does not claim dispatched work was cancelled.
              status: withdrawalStatus,
            } as never;
          }
          if (tool.name === "t3_delegated_launch_lookup") {
            if (unreachable)
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic unreachable",
              });
            assert.isFalse(options?.recordLinkMetadata);
            assert.deepEqual<unknown>(input, {
              wireRequestId: forwardedRequestId(
                envelope.scope.requestNamespace,
                envelope.launch.clientRequestId!,
              ),
              projectId: result.projectId,
            });
            assert.equal(scope.requestNamespace, envelope.scope.requestNamespace);
            assert.equal(options?.expectedGeneration, envelope.linkGeneration);
            assert.equal(options?.existingTask, true);
            if (blockLookup) {
              yield* Deferred.succeed(lookupEntered, undefined);
              yield* Deferred.await(releaseLookup);
            }
            lookups++;
            if (shellCancellation !== undefined || receipt === "absent")
              return {
                state: "created",
                projectId: result.projectId,
                threadId: result.threadId,
                runId: null,
              } as never;
            if (receipt === "other")
              return {
                state: "created",
                projectId: result.projectId,
                threadId: ThreadId.make("remote:another-request"),
                runId: RunId.make("remote:another-run"),
              } as never;
            return {
              state: remoteExecutions > 0 ? "created" : "unknown",
              projectId: result.projectId,
              threadId: remoteExecutions > 0 ? result.threadId : null,
              runId: remoteExecutions > 0 ? result.runId : null,
            } as never;
          }
          if (tool.name === "t3_delegated_launch_cancel") {
            observations++;
            assert.deepEqual<unknown>(input, {
              clientRequestId: envelope.launch.clientRequestId,
              projectId: result.projectId,
            });
            if (unreachable)
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic unreachable",
              });
            if (shellCancellation !== undefined)
              return { state: shellCancellation, projectId: result.projectId } as never;
            if (remoteExecutions > 0)
              return {
                state: "started",
                threadId: result.threadId,
                runId: result.runId,
                projectId: result.projectId,
              } as never;
            if (withdrawalStatus === "dispatching" || withdrawalStatus === "dispatched")
              return { state: "unknown", projectId: result.projectId } as never;
            if (held) {
              withdrawals++;
              held = false;
              yield* Deferred.succeed(withdrew, undefined);
            }
            return { state: "closed", projectId: result.projectId } as never;
          }
          const saved = yield* store.get(commandId);
          assert.equal(saved?.taskId, taskId);
          assert.equal(saved?.launchStarted, true);
          assert.include(
            task?.result === null ? ["running", "waiting"] : ["cancelled"],
            task?.status,
          );
          launches++;
          if (holdRecovery) blockProbe = true;
          keys.push((input as { clientRequestId?: string }).clientRequestId);
          namespaces.push(scope.requestNamespace);
          activeLaunches++;
          maxActiveLaunches = Math.max(maxActiveLaunches, activeLaunches);
          return yield* Effect.gen(function* () {
            yield* Deferred.succeed(launchEntered, undefined);
            if (blockLaunch) yield* Deferred.await(launchRelease);
            if (launchFailure !== undefined && failuresRemaining-- > 0) return yield* launchFailure;
            if (unreachable)
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic unreachable",
              });
            if (held || denied)
              return yield* new OrchestratorMcpFailure({
                code: denied ? "remote_admission_denied" : "remote_admission_pending",
                message: "Synthetic admission",
                remoteAdmission: {
                  id: "held-1",
                  bindingDigest: "a".repeat(64),
                  status: denied ? "denied" : "held",
                },
              });
            if (withdrawalStatus === "dispatching")
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Dispatch is claimed but its receipt is not available.",
                remoteAdmission: {
                  id: "held-1",
                  bindingDigest: "a".repeat(64),
                  status: "dispatching",
                },
              });
            if (remoteExecutions === 0) remoteExecutions++;
            if (lostAcknowledgement)
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic lost acknowledgement",
              });
            return (shellOnly ? { ...result, runId: null } : result) as never;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeLaunches--;
              }),
            ),
          );
        }),
    }),
  );
  const create = (onBound = () => Effect.void) =>
    Effect.gen(function* () {
      const lifetime = yield* Scope.make();
      const lifecycle = yield* Lifecycle.make(
        () => onBound().pipe(Effect.andThen(Deferred.succeed(bound, undefined)), Effect.asVoid),
        readProjection,
      ).pipe(Effect.provide(dependencies), Effect.provideService(Scope.Scope, lifetime));
      return { lifecycle, close: Scope.close(lifetime, Exit.succeed(undefined)) };
    });
  return {
    create,
    store,
    blockReservationIndex: () => {
      blockReservationIndex = true;
    },
    reservationVisible,
    releaseReservation,
    bound,
    withdrew,
    keys,
    namespaces,
    launchSentAts,
    otherSentAts,
    parked,
    releasePark,
    lookupEntered,
    releaseLookup,
    shellOnly: () => {
      shellOnly = true;
    },
    receipt: (value: typeof receipt) => {
      receipt = value;
    },
    getLookups: () => lookups,
    settleParent: () => {
      settledAt = DateTime.makeUnsafe("2026-10-22T00:00:00.000Z");
    },
    shellCancellation: (state: NonNullable<typeof shellCancellation>) => {
      shellCancellation = state;
    },
    blockPark: () => {
      blockPark = true;
    },
    blockLookup: () => {
      blockLookup = true;
    },
    launchEntered,
    launchRelease,
    dispatchRacedCancel: (status: "dispatched" | "dispatching" | "denied" = "dispatched") => {
      withdrawalStatus = status;
      if (status === "dispatched") remoteExecutions = 1;
    },
    getTask: () => task!,
    probeEntered,
    probeRelease,
    blockProbe: () => {
      blockProbe = true;
    },
    /**
     * A submit whose launch is held or unacknowledged starts recovery, which retries at once and
     * races the test's next step. This stops every attempt after the first launch at its probe,
     * before it can launch, until the test completes `probeRelease`.
     */
    holdRecovery: () => {
      holdRecovery = true;
    },
    getObservations: () => observations,
    getCounts: () => ({
      launches,
      probes,
      maxActiveLaunches,
      remoteExecutions,
      withdrawals,
      notices: notices.size,
    }),
    getNotices: () => [...notices.entries()],
    observationSupported: (value: boolean) => {
      observationSupported = value;
    },
    held: (value: boolean) => {
      held = value;
    },
    denied: () => {
      denied = true;
    },
    denialWrite,
    failDenialWrite: (value: boolean) => {
      failDenialWrite = value;
    },
    recordAncestorStop: recordAcceptedAncestorStop(sql, envelope.request.parentThreadId),
    unreachable: (value: boolean) => {
      unreachable = value;
    },
    linkState: (value: typeof linkState) => {
      linkState = value;
    },
    launchFailure: (value: OrchestratorMcpFailure | undefined, count = Infinity) => {
      launchFailure = value;
      failuresRemaining = count;
    },
    probeFailure: (value: OrchestratorMcpFailure | undefined) => {
      probeFailure = value;
    },
    acknowledge: () => {
      lostAcknowledgement = false;
    },
    lostAcknowledgement: () => {
      lostAcknowledgement = true;
    },
    blockLaunch: () => {
      blockLaunch = true;
    },
  };
});

it.effect("CSR-F1 refuses an unsupported peer before any new remote launch", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.observationSupported(false);
    const active = yield* fixture.create();
    yield* active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    assert.equal(fixture.getCounts().launches, 0);
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal(fixture.getTask().status, "failed");
    assert.match(fixture.getTask().result ?? "", /observation.*unsupported/i);
    const intent = yield* fixture.store.get(commandId);
    assert.equal(intent?.launchStarted, false);
    assert.equal(intent?.status, "denied");
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["lost receipt", "held admission"] as const)(
  "CSR-F1 preserves an unknown launch and its %s while observation support is unavailable",
  (state) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      if (state === "lost receipt")
        yield* sql`CREATE TRIGGER simulated_crash BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents BEGIN SELECT RAISE(ABORT, 'synthetic crash after remote launch'); END`;
      else fixture.held(true);
      const first = yield* fixture.create();
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      yield* first.close;
      if (state === "lost receipt") yield* sql`DROP TRIGGER simulated_crash`;
      const original = yield* fixture.store.get(commandId);
      assert.equal(original?.launchStarted, true);
      assert.equal(original?.launched, null);
      const launches = fixture.getCounts().launches;
      fixture.observationSupported(false);

      const recovering = yield* fixture.create();
      yield* recovering.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      assert.equal(fixture.getCounts().launches, launches);
      assert.equal(fixture.getTask().result, null);
      const pending = yield* fixture.store.get(commandId);
      assert.equal(pending?.status, "pending");
      assert.equal(pending?.launchStarted, true);
      assert.equal(pending?.launched, null);
      assert.deepEqual(pending?.admission, original?.admission);
      assert.match(fixture.getTask().progress ?? "", /reconciliation.*on hold/i);
      const holds = fixture
        .getNotices()
        .filter(([, text]) => /observation/i.test(text) && /reconciliation/i.test(text));
      assert.equal(holds.length, 1);
      yield* recovering.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      assert.equal(fixture.getCounts().launches, launches);
      assert.deepEqual(
        fixture
          .getNotices()
          .filter(([, text]) => /observation/i.test(text) && /reconciliation/i.test(text)),
        holds,
      );
      const probes = fixture.getCounts().probes;
      yield* TestClock.adjust("1 day");
      assert.equal(fixture.getCounts().probes, probes);
      yield* recovering.close;

      fixture.observationSupported(true);
      fixture.held(false);
      const resumed = yield* fixture.create();
      yield* resumed.lifecycle.start;
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      assert.equal(fixture.getTask().id, original?.taskId);
      assert.equal(fixture.getTask().remoteChild?.runId, "remote:run");
      yield* resumed.close;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "recovers a launch acknowledgement lost before local persistence after restart using the original key",
  () =>
    Effect.gen(function* () {
      const createdAt = "2026-10-26T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(createdAt));
      const fixture = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER simulated_crash BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents BEGIN SELECT RAISE(ABORT, 'synthetic crash after remote launch'); END`;
      const first = yield* fixture.create();
      const submitted = yield* first.lifecycle.submit(
        commandId,
        { task: "Inspect fixture" },
        envelope,
      );
      assert.equal(submitted.taskId, derive.delegatedTaskNode({ commandId }));
      assert.equal((yield* fixture.store.get(commandId))?.launched, null);
      yield* first.close;
      yield* sql`DROP TRIGGER simulated_crash`;
      yield* TestClock.adjust("1 hour");
      const restarted = yield* fixture.create();
      yield* restarted.lifecycle.start;
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.isAtLeast(fixture.getCounts().launches, 2);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      assert.deepEqual(new Set(fixture.launchSentAts), new Set([createdAt]));
      assert.equal((yield* fixture.store.get(commandId))?.createdAt, createdAt);
      assert.equal(fixture.getTask().remoteChild?.runId, "remote:run");
      yield* restarted.close;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "held admission keeps the reserved task nonterminal and approval binds that same task after restart",
  () =>
    Effect.gen(function* () {
      const createdAt = "2026-10-26T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(createdAt));
      const fixture = yield* makeFixture;
      fixture.held(true);
      const first = yield* fixture.create();
      const submitted = yield* first.lifecycle.submit(
        commandId,
        { task: "Inspect fixture" },
        envelope,
      );
      assert.equal(fixture.getTask().id, submitted.taskId);
      assert.equal(fixture.getTask().result, null);
      assert.equal(fixture.getTask().status, "waiting");
      assert.equal(fixture.getTask().progress, "Awaiting owner approval in Destination.");
      assert.equal(fixture.getCounts().notices, 1);
      assert.equal(fixture.getTask().remoteChild, undefined);
      assert.equal(fixture.getCounts().remoteExecutions, 0);
      assert.deepEqual(new Set(fixture.launchSentAts), new Set([createdAt]));
      yield* TestClock.adjust("10 seconds");
      const launchesBeforeRetry = fixture.getCounts().launches;
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      assert.equal(fixture.getCounts().launches, launchesBeforeRetry);
      yield* TestClock.adjust("10 minutes");
      assert.isAbove(fixture.getCounts().launches, launchesBeforeRetry);
      assert.deepEqual(new Set(fixture.launchSentAts), new Set([createdAt]));
      yield* first.close;
      yield* TestClock.adjust("1 hour");
      fixture.held(false);
      const restarted = yield* fixture.create();
      yield* restarted.lifecycle.start;
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getTask().id, submitted.taskId);
      assert.equal(fixture.getTask().result, null);
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.deepEqual(new Set(fixture.launchSentAts), new Set([createdAt]));
      assert.deepEqual(new Set(fixture.otherSentAts), new Set([undefined]));
      assert.equal((yield* fixture.store.get(commandId))?.createdAt, createdAt);
      yield* restarted.close;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancellation while unreachable stays durable and binding after restart still owes a stop",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.held(true);
      const first = yield* fixture.create();
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      fixture.unreachable(true);
      yield* first.lifecycle.cancelPending(fixture.getTask(), cancelId, "Owner cancelled");
      assert.equal(fixture.getTask().status, "cancelled");
      assert.equal((yield* fixture.store.pending).length, 1);
      yield* first.close;
      fixture.held(false);
      fixture.unreachable(false);
      fixture.dispatchRacedCancel();
      const restarted = yield* fixture.create();
      yield* restarted.lifecycle.start;
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getTask().status, "cancelled");
      assert.equal(fixture.getTask().remoteChild?.stoppedThere, false);
      yield* restarted.close;
    }).pipe(Effect.provide(layer)),
);

it.effect("cancels a visible reservation before its task id is indexed", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.blockReservationIndex();
    const active = yield* fixture.create();
    const submitting = yield* active.lifecycle
      .submit(commandId, { task: "Inspect fixture" }, envelope)
      .pipe(Effect.forkChild);
    yield* Deferred.await(fixture.reservationVisible);
    assert.isNull((yield* fixture.store.get(commandId))?.taskId);
    assert.equal(
      (yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId)).status,
      "cancel_requested",
    );
    assert.equal(fixture.getTask().status, "cancelled");
    yield* Deferred.succeed(fixture.releaseReservation, undefined);
    yield* Fiber.join(submitting);
    assert.equal(fixture.getCounts().launches, 0);
    const intent = yield* fixture.store.get(commandId);
    assert.equal(intent?.status, "stopped");
    assert.isFalse(intent?.launchStarted);
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("cancel committed during the capability read prevents claiming the launch", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.blockProbe();
    const active = yield* fixture.create();
    const submitting = yield* active.lifecycle
      .submit(commandId, { task: "Inspect fixture" }, envelope)
      .pipe(Effect.forkChild);
    yield* Deferred.await(fixture.probeEntered);
    yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId);
    yield* Deferred.succeed(fixture.probeRelease, undefined);
    yield* Fiber.join(submitting);
    yield* TestClock.adjust("1 hour");
    assert.equal(fixture.getCounts().launches, 0);
    const intent = yield* fixture.store.get(commandId);
    assert.equal(intent?.status, "stopped");
    assert.equal(intent?.launchStarted, false);
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "ancestor Stop blocks only earlier reservations while fan-out is pending (%s)",
  (stopAfterReservation) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      if (!stopAfterReservation) yield* fixture.recordAncestorStop;
      fixture.blockProbe();
      const active = yield* fixture.create();
      const submitting = yield* active.lifecycle
        .submit(commandId, { task: "Inspect fixture" }, envelope)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.probeEntered);
      if (stopAfterReservation) yield* fixture.recordAncestorStop;
      yield* Deferred.succeed(fixture.probeRelease, undefined);
      yield* Fiber.join(submitting);
      assert.equal(fixture.getCounts().launches, stopAfterReservation ? 0 : 1);
      const intent = yield* fixture.store.get(commandId);
      assert.equal(intent?.status, stopAfterReservation ? "stopped" : "recorded");
      assert.equal(intent?.launchStarted, !stopAfterReservation);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect("a saved exact denial settles after restart without a second launch request", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.held(true);
    const first = yield* fixture.create();
    yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    yield* first.close;
    fixture.denied();
    fixture.failDenialWrite(true);
    const interrupted = yield* fixture.create();
    yield* interrupted.lifecycle.start;
    yield* Deferred.await(fixture.denialWrite);
    yield* interrupted.close;
    assert.equal(fixture.getTask().result, null);
    assert.deepInclude((yield* fixture.store.get(commandId))?.admission ?? {}, {
      firstExactHold: true,
      status: "denied",
    });
    const launches = fixture.getCounts().launches;
    fixture.failDenialWrite(false);
    const restarted = yield* fixture.create();
    yield* restarted.lifecycle.start;
    yield* TestClock.adjust("1 minute");
    assert.equal(fixture.getTask().result, "Remote admission denied.");
    assert.equal((yield* fixture.store.get(commandId))?.status, "denied");
    assert.equal(fixture.getCounts().launches, launches);
    yield* restarted.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("denying the definitively held first submission settles the original task", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.held(true);
    const first = yield* fixture.create();
    yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    assert.equal((yield* fixture.store.get(commandId))?.admission?.firstExactHold, true);
    yield* first.close;
    fixture.denied();
    const restarted = yield* fixture.create();
    yield* restarted.lifecycle.start;
    yield* TestClock.adjust("1 hour");
    assert.equal(fixture.getTask().result, "Remote admission denied.");
    assert.equal((yield* fixture.store.get(commandId))?.status, "denied");
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    yield* restarted.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("denied admission completes distinctly without remote execution", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.denied();
    const first = yield* fixture.create();
    yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    assert.equal(fixture.getTask().status, "failed");
    assert.equal(fixture.getTask().result, "Remote admission denied.");
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal((yield* fixture.store.pending).length, 0);
    yield* first.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("withdraws held admission through the same connection before any provider executes", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.held(true);
    const first = yield* fixture.create();
    yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    yield* first.lifecycle.cancelPending(fixture.getTask(), cancelId, "Withdraw");
    yield* first.close;
    const restarted = yield* fixture.create();
    yield* restarted.lifecycle.start;
    yield* Deferred.await(fixture.withdrew);
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal(fixture.getTask().status, "cancelled");
    yield* restarted.close;
  }).pipe(Effect.provide(layer)),
);

/** Steps the clock until the quick attempts are spent; the next one is then minutes away. */
const spendQuickAttempts = Effect.fn("test.spendQuickAttempts")(function* (
  count: () => number,
  target: number,
) {
  for (let step = 0; count() < target && step < 120; step++) yield* TestClock.adjust("5 seconds");
  assert.equal(count(), target);
  yield* TestClock.adjust("2 minutes");
  assert.equal(count(), target);
});
/** A day of attempts at the capped five-minute delay. */
const assertSlowDay = (attempts: number) => {
  assert.isAtLeast(attempts, 287);
  assert.isAtMost(attempts, 289);
};

it.effect.each([6, 30, 600] as const)(
  "a launch whose answer was lost is bound once its machine returns after %s minutes",
  (minutes) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.lostAcknowledgement();
      const active = yield* fixture.create();
      yield* active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      fixture.probeFailure(
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "Synthetic outage" }),
      );
      yield* TestClock.adjust(Duration.minutes(minutes));
      assert.equal(fixture.getTask().remoteChild, undefined);
      assert.equal(fixture.getTask().status, "waiting");
      assert.equal(fixture.getCounts().notices, 1);

      fixture.probeFailure(undefined);
      fixture.acknowledge();
      yield* TestClock.adjust("5 minutes");
      assert.equal(fixture.getTask().remoteChild?.runId, "remote:run");
      assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.equal(fixture.getCounts().notices, 1);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      const settled = fixture.getCounts();
      yield* TestClock.adjust("1 day");
      assert.deepEqual(fixture.getCounts(), settled);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["submit", "startup", "replay", "cancellation"] as const)(
  "%s activation slows down after eight failed recovery attempts, excluding synchronous submit",
  (entry) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      if (entry !== "submit") {
        fixture.held(true);
        const first = yield* fixture.create();
        yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
        yield* first.close;
      }
      const before = yield* fixture.store.get(commandId);
      fixture.unreachable(true);
      const active = yield* fixture.create();
      const activate = () => {
        switch (entry) {
          case "submit":
            return active.lifecycle
              .submit(commandId, { task: "Inspect fixture" }, envelope)
              .pipe(Effect.asVoid);
          case "startup":
            return active.lifecycle.start;
          case "replay":
            return active.lifecycle
              .replay(commandId, { task: "Inspect fixture" })
              .pipe(Effect.asVoid);
          case "cancellation":
            return active.lifecycle
              .cancelPending(fixture.getTask(), cancelId, "Owner cancelled")
              .pipe(Effect.asVoid);
        }
      };
      const count = () =>
        entry === "cancellation" ? fixture.getObservations() : fixture.getCounts().launches;
      const initialCalls = count();
      yield* activate();
      yield* spendQuickAttempts(count, initialCalls + (entry === "submit" ? 9 : 8));
      if (entry !== "cancellation") yield* Deferred.await(fixture.parked);
      const pending = yield* fixture.store.get(commandId);
      assert.equal(pending?.status, "pending");
      assert.equal(pending?.launchStarted, true);
      assert.deepEqual(pending?.envelope, envelope);
      assert.equal(pending?.taskId, fixture.getTask().id);
      if (before !== undefined) {
        assert.equal(pending?.createdAt, before.createdAt);
        assert.deepEqual(pending?.admission, before.admission);
      }
      assert.equal(fixture.getTask().result === null, entry !== "cancellation");
      if (entry === "cancellation") assert.equal(fixture.getTask().status, "cancelled");
      else assert.match(fixture.getTask().progress ?? "", /reconciliation.*on hold/i);
      const spent = count();
      yield* TestClock.adjust("1 day");
      assertSlowDay(count() - spent);

      // A deliberate activation gets a fresh window of quick attempts, retaining identity
      // and the one durable reconciliation notice across both windows.
      const reopened = count();
      yield* activate();
      yield* spendQuickAttempts(count, reopened + 8);
      assert.equal(
        fixture.getNotices().filter(([id]) => id.endsWith(":reconciliation-notice")).length,
        entry === "cancellation" ? 0 : 1,
      );
      assert.equal(fixture.getCounts().remoteExecutions, 0);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      assert.deepEqual(yield* fixture.store.get(commandId), pending);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "invalid_request",
  "request_conflict",
  "capability_denied",
  "model_unavailable",
  "provider_unavailable",
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
] as const)("first typed %s refusal rejects without automatic retries", (code) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.launchFailure(
      new OrchestratorMcpFailure({ code, message: "Synthetic permanent refusal" }),
    );
    const active = yield* fixture.create();
    yield* active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    assert.equal(fixture.getTask().status, "failed");
    assert.equal(fixture.getCounts().launches, 1);
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal((yield* fixture.store.get(commandId))?.status, "denied");
    const stopped = fixture.getCounts();
    yield* TestClock.adjust("1 day");
    assert.deepEqual(fixture.getCounts(), stopped);
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["missing", "replaced", "probe refusal", "request conflict", "denial"] as const)(
  "%s after possible execution parks the original intent without spinning or fabricating failure",
  (refusal) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.unreachable(true);
      const first = yield* fixture.create();
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      yield* first.close;
      const original = yield* fixture.store.get(commandId);
      fixture.unreachable(false);
      if (refusal === "missing" || refusal === "replaced") fixture.linkState(refusal);
      else if (refusal === "probe refusal")
        fixture.probeFailure(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Synthetic probe refusal",
          }),
        );
      else
        fixture.launchFailure(
          new OrchestratorMcpFailure({
            code: refusal === "denial" ? "remote_admission_denied" : "request_conflict",
            message: "Synthetic later refusal",
            ...(refusal === "denial"
              ? {
                  remoteAdmission: {
                    id: "held-1",
                    bindingDigest: "a".repeat(64),
                    status: "denied" as const,
                  },
                }
              : {}),
          }),
        );
      const active = yield* fixture.create();
      yield* active.lifecycle.start;
      yield* Deferred.await(fixture.parked);
      assert.equal(fixture.getTask().result, null);
      assert.equal(fixture.getTask().status, "waiting");
      const pending = yield* fixture.store.get(commandId);
      assert.deepEqual({ ...pending, admission: original?.admission }, original);
      if (refusal === "denial") assert.equal(pending?.admission?.status, "denied");
      else assert.deepEqual(pending?.admission, original?.admission);
      assert.match(fixture.getTask().progress ?? "", /execution may already exist/i);
      const stopped = fixture.getCounts();
      yield* TestClock.adjust("1 day");
      assert.deepEqual(fixture.getCounts(), stopped);
      assert.equal(fixture.getCounts().notices, 1);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["lost acknowledgement", "lost persistence", "dispatching"] as const)(
  "%s remains nonterminal after recovery exhaustion",
  (unknown) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      if (unknown === "lost acknowledgement") fixture.lostAcknowledgement();
      else if (unknown === "lost persistence")
        yield* sql`CREATE TRIGGER simulated_crash BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents BEGIN SELECT RAISE(ABORT, 'synthetic crash after remote launch'); END`;
      else
        fixture.launchFailure(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Dispatching without a receipt",
            remoteAdmission: {
              id: "held-1",
              bindingDigest: "a".repeat(64),
              status: "dispatching",
            },
          }),
        );
      const active = yield* fixture.create();
      yield* active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      yield* spendQuickAttempts(() => fixture.getCounts().launches, 9);
      yield* Deferred.await(fixture.parked);
      assert.equal(fixture.getCounts().remoteExecutions, unknown === "dispatching" ? 0 : 1);
      assert.equal(fixture.getTask().result, null);
      assert.equal(fixture.getTask().status, "waiting");
      const pending = yield* fixture.store.get(commandId);
      assert.equal(pending?.status, "pending");
      assert.equal(pending?.launchStarted, true);
      assert.equal(pending?.launched, null);
      if (unknown === "dispatching") assert.equal(pending?.admission?.status, "dispatching");
      yield* TestClock.adjust("1 day");
      assertSlowDay(fixture.getCounts().launches - 9);
      assert.equal(fixture.getCounts().remoteExecutions, unknown === "dispatching" ? 0 : 1);
      assert.equal(fixture.getCounts().notices, 1);
      assert.equal(fixture.getTask().result, null);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each([0, 8])(
  "held approval remains actionable beyond the budget after %s initial errors and binds the original task",
  (errors) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.held(true);
      fixture.launchFailure(
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "Synthetic transient" }),
        errors,
      );
      const active = yield* fixture.create();
      const submitted = yield* active.lifecycle.submit(
        commandId,
        { task: "Inspect fixture" },
        envelope,
      );
      yield* TestClock.adjust("1 hour");
      assert.isAbove(fixture.getCounts().launches, errors + 8);
      assert.equal(fixture.getTask().progress, "Awaiting owner approval in Destination.");
      assert.equal(fixture.getTask().result, null);
      assert.equal(fixture.getCounts().notices, 1);
      const original = yield* fixture.store.get(commandId);
      assert.equal(original?.admission?.status, "held");
      fixture.held(false);
      yield* TestClock.adjust("10 minutes");
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getTask().id, submitted.taskId);
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.equal(fixture.getCounts().notices, 1);
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      assert.deepEqual(new Set(fixture.launchSentAts), new Set([original?.createdAt]));
      const recorded = yield* fixture.store.get(commandId);
      assert.equal(recorded?.status, "recorded");
      assert.deepEqual(recorded?.envelope, original?.envelope);
      assert.deepEqual(recorded?.admission, original?.admission);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect("submit, startup, replay and cancellation share one in-flight activation", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.blockLaunch();
    fixture.unreachable(true);
    const active = yield* fixture.create();
    const first = yield* active.lifecycle
      .submit(commandId, { task: "Inspect fixture" }, envelope)
      .pipe(Effect.forkChild);
    yield* Deferred.await(fixture.launchEntered);
    const duplicates = yield* Effect.all(
      [
        active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope),
        active.lifecycle.replay(commandId, { task: "Inspect fixture" }),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* active.lifecycle.start;
    yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId, "Owner cancelled");
    assert.equal(fixture.getCounts().launches, 1);
    yield* Deferred.succeed(fixture.launchRelease, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(duplicates);
    yield* TestClock.adjust("1 hour");
    assert.equal(fixture.getCounts().maxActiveLaunches, 1);
    assert.equal(fixture.getCounts().launches, 1);
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal((yield* fixture.store.get(commandId))?.status, "pending");
    assert.equal(fixture.getTask().status, "cancelled");
    assert.isAbove(fixture.getObservations(), 0);
    fixture.unreachable(false);
    yield* active.lifecycle.start;
    yield* TestClock.adjust("1 hour");
    assert.equal(fixture.getCounts().launches, 1);
    assert.equal(fixture.getCounts().remoteExecutions, 0);
    assert.equal(fixture.getTask().remoteChild, undefined);
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("healthy approval holds do not reset failures already spent in the activation", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const transient = new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Synthetic transient",
    });
    fixture.held(true);
    // One synchronous failure and seven recovery failures precede healthy holds.
    fixture.launchFailure(transient, 8);
    const active = yield* fixture.create();
    yield* active.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
    yield* TestClock.adjust("1 hour");
    assert.equal(fixture.getTask().progress, "Awaiting owner approval in Destination.");
    const launches = fixture.getCounts().launches;
    fixture.launchFailure(transient, 1);
    yield* TestClock.adjust("5 minutes");
    yield* Deferred.await(fixture.parked);
    assert.equal(fixture.getCounts().launches, launches + 1);
    assert.equal(fixture.getTask().result, null);
    assert.equal((yield* fixture.store.get(commandId))?.admission?.status, "held");
    const notices = fixture.getCounts().notices;
    yield* TestClock.adjust("1 day");
    assertSlowDay(fixture.getCounts().launches - launches - 1);
    assert.equal(fixture.getCounts().notices, notices);
    // An approval that comes after the budget is spent still binds the original task.
    fixture.held(false);
    yield* TestClock.adjust("5 minutes");
    assert.equal(fixture.getTask().remoteChild?.runId, "remote:run");
    assert.equal(fixture.getCounts().remoteExecutions, 1);
    yield* active.close;
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["dispatching", "denied"] as const)(
  "cancellation reconciles authenticated withdrawal status %s without losing stop debt",
  (status) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.held(true);
      fixture.holdRecovery();
      const first = yield* fixture.create();
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      yield* Deferred.await(fixture.probeEntered);
      yield* first.close;
      yield* Deferred.succeed(fixture.probeRelease, undefined);
      fixture.held(false);
      fixture.dispatchRacedCancel(status);
      const active = yield* fixture.create();
      yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId, "Withdraw");
      if (status === "dispatching") yield* spendQuickAttempts(fixture.getObservations, 8);
      else yield* TestClock.adjust("1 hour");
      assert.equal(fixture.getTask().status, "cancelled");
      assert.equal(fixture.getCounts().remoteExecutions, 0);
      const intent = yield* fixture.store.get(commandId);
      assert.equal(intent?.status, status === "denied" ? "stopped" : "pending");
      if (status === "dispatching") {
        assert.equal(fixture.getTask().remoteChild, undefined);
        assert.equal(intent?.admission?.status, "held");
        yield* TestClock.adjust("1 day");
        assertSlowDay(fixture.getObservations() - 8);
        assert.equal(fixture.getCounts().remoteExecutions, 0);
      } else assert.equal(fixture.getCounts().launches, 1);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "startup drops finished intents past the thirty day window and still resumes an older pending one",
  () =>
    Effect.gen(function* () {
      const day = 24 * 60 * 60 * 1000;
      const now = Date.parse("2026-11-10T12:00:00.000Z");
      const at = (daysAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(now - daysAgo * day));
      yield* TestClock.setTime(now - 45 * day);
      const fixture = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER simulated_crash BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents BEGIN SELECT RAISE(ABORT, 'synthetic crash after remote launch'); END`;
      const first = yield* fixture.create();
      yield* first.lifecycle.submit(commandId, { task: "Inspect fixture" }, envelope);
      yield* first.close;
      yield* sql`DROP TRIGGER simulated_crash`;
      const insert = (id: string, status: string, createdAt: string) =>
        sql`INSERT INTO jones_remote_delegation_intents
          (command_id, request_json, envelope_json, status, created_at)
          VALUES (${id}, '{}', '{}', ${status}, ${createdAt})`;
      yield* insert("finished:old", "recorded", at(31));
      yield* insert("stopped:old", "stopped", at(60));
      yield* insert("finished:recent", "recorded", at(29));
      const remaining = sql<{ readonly command_id: string }>`
        SELECT command_id FROM jones_remote_delegation_intents ORDER BY command_id`.pipe(
        Effect.map((rows) => rows.map((row) => row.command_id)),
      );
      yield* TestClock.setTime(now);
      const restarted = yield* fixture.create();
      yield* restarted.lifecycle.start;
      yield* Deferred.await(fixture.bound);
      // The pending intent was resumed although it is forty-five days old; the finished
      // ones past the window are gone, and the one inside it is kept.
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      assert.equal(fixture.getTask().remoteChild?.runId, "remote:run");
      assert.deepEqual(yield* remaining, ["finished:recent", commandId]);
      assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
      yield* restarted.close;

      // Once it has finished, the old intent leaves with the next startup.
      const later = yield* fixture.create();
      yield* later.lifecycle.start;
      assert.deepEqual(yield* remaining, ["finished:recent"]);
      yield* later.close;
    }).pipe(Effect.provide(layer)),
);

// A provider restart re-issues the parent's credential: the same thread and key arrive under a new
// command id and request namespace, which would forward under a different peer key.
const reissuedId = CommandId.make("remote:intent:reissued");
const reissuedEnvelope: Store.IntentEnvelope = {
  ...envelope,
  scope: {
    ...envelope.scope,
    requestNamespace: "provider:source:session-2",
    thread: { ...envelope.scope.thread, providerSessionId: "session-2" },
  },
  request: { ...envelope.request, commandId: reissuedId },
};

it.effect(
  "a same-key delegate after credential re-issue returns the original task and sends no second launch",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const sql = yield* SqlClient.SqlClient;
      // The remote child starts, but its reply is lost before it is recorded here.
      yield* sql`CREATE TRIGGER simulated_crash BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents BEGIN SELECT RAISE(ABORT, 'synthetic crash after remote launch'); END`;
      const first = yield* fixture.create();
      const original = yield* first.lifecycle.submit(
        commandId,
        { task: "Inspect fixture" },
        envelope,
      );
      yield* first.close;
      yield* sql`DROP TRIGGER simulated_crash`;
      assert.equal((yield* fixture.store.get(commandId))?.launched, null);
      const restarted = yield* fixture.create();
      const retried = yield* restarted.lifecycle.submit(
        reissuedId,
        { task: "Inspect fixture" },
        reissuedEnvelope,
        reissuedEnvelope.launch.clientRequestId,
      );
      assert.equal(retried.taskId, original.taskId);
      assert.isUndefined(yield* fixture.store.get(reissuedId));
      // The retry resumes the original intent rather than leaving it for the next startup.
      assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
      assert.equal(fixture.getCounts().remoteExecutions, 1);
      // Only the original intent's identity ever reaches the peer.
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      assert.deepEqual(new Set(fixture.keys), new Set([envelope.launch.clientRequestId]));
      yield* restarted.close;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a same-key delegate after credential re-issue returns the recorded task without launching",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const first = yield* fixture.create();
      const original = yield* first.lifecycle.submit(
        commandId,
        { task: "Inspect fixture" },
        envelope,
      );
      yield* Deferred.await(fixture.bound);
      assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
      yield* first.close;
      const launches = fixture.getCounts().launches;
      const restarted = yield* fixture.create();
      const retried = yield* restarted.lifecycle.submit(
        reissuedId,
        { task: "Inspect fixture" },
        reissuedEnvelope,
        reissuedEnvelope.launch.clientRequestId,
      );
      assert.equal(retried.taskId, original.taskId);
      assert.equal(fixture.getCounts().launches, launches);
      assert.isUndefined(yield* fixture.store.get(reissuedId));
      assert.deepEqual(new Set(fixture.namespaces), new Set([envelope.scope.requestNamespace]));
      yield* restarted.close;
    }).pipe(Effect.provide(layer)),
);

it.effect("binds an already recorded remote run after its original link has been replaced", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const first = yield* fixture.create();
    fixture.lostAcknowledgement();
    fixture.holdRecovery();
    yield* first.lifecycle.submit(commandId, {}, envelope);
    yield* Deferred.await(fixture.probeEntered);
    yield* first.close;
    // Later attempts pass the probe again, so a relaunch would be counted.
    yield* Deferred.succeed(fixture.probeRelease, undefined);
    assert.equal(fixture.getCounts().launches, 1);
    const threadId = ThreadId.make("original:thread");
    const runId = RunId.make("original:run");
    yield* fixture.store.launched(commandId, {
      threadId,
      runId,
      projectId: envelope.launch.projectId!,
      modelSelection: envelope.launch.modelSelection!,
      status: "running",
    });
    fixture.linkState("replaced");
    const after = yield* fixture.create();
    yield* after.lifecycle.start;
    yield* Deferred.await(fixture.bound);
    assert.deepEqual(fixture.getTask().remoteChild, {
      environmentId: envelope.environmentId,
      label: envelope.label,
      threadId,
      runId,
      title: envelope.launch.title,
    });
    yield* after.close;
    assert.equal(fixture.getCounts().launches, 1);
    assert.equal(fixture.getCounts().remoteExecutions, 1);
    assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["submission", "background recovery"] as const)(
  "a cancel during a shell-only park in %s hands the owed Stop to the follower",
  (worker) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.shellOnly();
      fixture.blockPark();
      if (worker === "background recovery")
        fixture.launchFailure(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Synthetic first attempt failure",
          }),
          1,
        );
      const stops: RunId[] = [];
      const active = yield* fixture.create(() =>
        Effect.sync(() => {
          const { remoteChild } = fixture.getTask();
          if (remoteChild?.stoppedThere === false && remoteChild.runId !== undefined)
            stops.push(remoteChild.runId);
        }),
      );
      const submission = yield* active.lifecycle
        .submit(commandId, {}, envelope)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(fixture.parked);
      assert.isNull((yield* fixture.store.get(commandId))?.launched?.runId);
      yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId);
      yield* Deferred.succeed(fixture.releasePark, undefined);
      yield* Fiber.join(submission);
      // No startup, replay, or other external activation follows the cancel.
      yield* TestClock.adjust("1 second");
      assert.deepEqual(stops, [RunId.make("remote:run")]);
      assert.equal(fixture.getObservations(), 1);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["closed", "closed offline", "unresolved"] as const)(
  "lookup preserves a cancelled shell with %s receiver evidence across reconstruction",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.shellOnly();
      fixture.shellCancellation(scenario === "unresolved" ? "unknown" : "closed");
      fixture.blockPark();
      const scope: McpThreadInvocationScope = {
        ...envelope.scope,
        capabilities: new Set(["orchestration"]),
        client: undefined,
        issuedAt: 0,
      };
      const exactEnvelope: Store.IntentEnvelope = {
        ...envelope,
        launch: {
          ...envelope.launch,
          delegatedFrom: {
            environmentId: scope.environmentId,
            threadId: scope.thread.threadId,
            title: "Parent",
          },
        },
      };
      const active = yield* fixture.create();
      const submission = yield* active.lifecycle
        .submit(commandId, {}, exactEnvelope)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(fixture.parked);
      assert.isNull((yield* fixture.store.get(commandId))?.launched?.runId);
      yield* active.lifecycle.cancelPending(fixture.getTask(), cancelId);
      yield* Deferred.succeed(fixture.releasePark, undefined);
      yield* Fiber.join(submission);
      yield* TestClock.adjust("1 second");
      yield* active.close;

      assert.equal(
        (yield* fixture.store.get(commandId))?.status,
        scenario === "unresolved" ? "pending" : "stopped",
      );
      assert.equal(fixture.getObservations(), 1);
      if (scenario === "closed offline") fixture.unreachable(true);
      const rebuilt = yield* fixture.create();
      const launches = fixture.getCounts().launches;
      assert.deepEqual(
        yield* rebuilt.lifecycle.lookup(scope, {
          clientRequestId: "exact-key",
          environmentId: envelope.environmentId,
        }),
        {
          outcome: "confirmed",
          localTask: {
            taskId: derive.delegatedTaskNode({ commandId }),
            terminalStatus: "cancelled",
          },
          receiverThreadId: ThreadId.make("remote:child"),
          receiverRunId: null,
          stopDuty: scenario === "unresolved" ? "owed" : "none",
        },
      );
      assert.equal(fixture.getCounts().launches, launches);
      assert.equal(fixture.getObservations(), 1);
      yield* rebuilt.close;
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["absent", "active"],
  ["other", "active"],
  ["absent", "settled"],
] as const)(
  "a launch with its receipt %s stays open however long it takes, then binds its own (%s parent)",
  ([receipt, parent]) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.shellOnly();
      fixture.receipt(receipt);
      if (parent === "settled") fixture.settleParent();
      const active = yield* fixture.create();
      yield* active.lifecycle.submit(commandId, {}, envelope);
      yield* TestClock.adjust("1 day");
      const before = fixture.getLookups();
      yield* TestClock.adjust("1 day");
      // Still asking, but slowly, and time alone never ends the task.
      assertSlowDay(fixture.getLookups() - before);
      assert.equal(fixture.getTask().status, "waiting");
      assert.equal(fixture.getTask().result, null);
      assert.isUndefined(fixture.getTask().remoteChild);
      assert.equal((yield* fixture.store.get(commandId))?.status, "pending");
      // A settled parent is not reopened to be told about the wait.
      assert.equal(fixture.getCounts().notices, parent === "settled" ? 0 : 1);

      fixture.receipt(undefined);
      yield* TestClock.adjust("10 minutes");
      yield* Deferred.await(fixture.bound);
      assert.equal(fixture.getTask().remoteChild?.runId, RunId.make("remote:run"));
      assert.equal((yield* fixture.store.get(commandId))?.status, "recorded");
      assert.equal(fixture.getCounts().launches, 1);
      const bound = fixture.getLookups();
      yield* TestClock.adjust("1 day");
      assert.equal(fixture.getLookups(), bound);
      yield* active.close;
    }).pipe(Effect.provide(layer)),
);

it.effect("a link replaced during shell-only lookup leaves the exact run unbound", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.shellOnly();
    const first = yield* fixture.create();
    yield* first.lifecycle.submit(commandId, {}, envelope);
    yield* first.close;

    fixture.blockLookup();
    const recovery = yield* fixture.create(() => Effect.die("A retired link started a follower"));
    const retry = yield* recovery.lifecycle.submit(commandId, {}, envelope).pipe(Effect.forkScoped);
    yield* Deferred.await(fixture.lookupEntered);
    fixture.linkState("replaced");
    yield* Deferred.succeed(fixture.releaseLookup, undefined);
    yield* Fiber.join(retry);
    assert.equal(fixture.getTask().status, "waiting");
    assert.isUndefined(fixture.getTask().remoteChild);
    const saved = yield* fixture.store.get(commandId);
    assert.equal(saved?.status, "pending");
    assert.isNull(saved?.launched?.runId);
    yield* recovery.close;
  }).pipe(Effect.provide(layer)),
);

it.effect("lookup resolves a lost launch receipt without changing either side", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    fixture.lostAcknowledgement();
    const { lifecycle, close } = yield* fixture.create();
    const scope: McpThreadInvocationScope = {
      ...envelope.scope,
      capabilities: new Set(["orchestration"]),
      client: undefined,
      issuedAt: 0,
    };
    const intentEnvelope: Store.IntentEnvelope = {
      ...envelope,
      launch: {
        ...envelope.launch,
        delegatedFrom: {
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
          title: "Parent",
        },
      },
    };
    const input = { clientRequestId: "exact-key", environmentId: envelope.environmentId };
    yield* lifecycle.submit(commandId, {}, intentEnvelope);
    yield* close;
    const intent = yield* fixture.store.get(commandId);
    const counts = fixture.getCounts();
    assert.isNull(intent?.launched);
    assert.deepEqual(yield* lifecycle.lookup(scope, input), {
      outcome: "confirmed",
      localTask: { taskId: derive.delegatedTaskNode({ commandId }), terminalStatus: null },
      receiverThreadId: ThreadId.make("remote:child"),
      receiverRunId: RunId.make("remote:run"),
      stopDuty: "none",
    });
    assert.deepEqual(yield* fixture.store.get(commandId), intent);
    assert.deepEqual(fixture.getCounts(), { ...counts, probes: counts.probes + 1 });

    const historicalId = CommandId.make("earlier:authenticated:delegation");
    yield* fixture.store.prepare(
      historicalId,
      {},
      {
        ...intentEnvelope,
        request: { ...intentEnvelope.request, commandId: historicalId },
      },
    );
    assert.deepEqual(yield* lifecycle.lookup(scope, input), {
      outcome: "unknown",
      localTask: null,
      receiverThreadId: null,
      receiverRunId: null,
      stopDuty: "unknown",
    });
  }).pipe(Effect.provide(layer)),
);

// Found by the launch-intent simulation (seed 344): the receiver is never fenced on this path,
// so only the saved exact denial can prove that nothing ran there.
it.effect(
  "lookup reports no effect when a cancel lands while the exact held denial is in flight",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.held(true);
      fixture.holdRecovery();
      const scope: McpThreadInvocationScope = {
        ...envelope.scope,
        capabilities: new Set(["orchestration"]),
        client: undefined,
        issuedAt: 0,
      };
      const exactEnvelope: Store.IntentEnvelope = {
        ...envelope,
        launch: {
          ...envelope.launch,
          delegatedFrom: {
            environmentId: scope.environmentId,
            threadId: scope.thread.threadId,
            title: "Parent",
          },
        },
      };
      const { lifecycle, close } = yield* fixture.create();
      yield* lifecycle.submit(commandId, {}, exactEnvelope);
      assert.equal((yield* fixture.store.get(commandId))?.admission?.firstExactHold, true);
      // The owner denies the hold. The poll that will report it waits on the wire.
      yield* Deferred.await(fixture.probeEntered);
      fixture.denied();
      fixture.blockLaunch();
      yield* Deferred.succeed(fixture.probeRelease, undefined);
      yield* TestClock.adjust("1 second");
      assert.equal(fixture.getCounts().launches, 2);
      yield* lifecycle.cancelPending(fixture.getTask(), cancelId, "Owner cancelled");
      yield* Deferred.succeed(fixture.launchRelease, undefined);
      yield* TestClock.adjust("1 hour");

      assert.deepInclude(yield* fixture.store.get(commandId), {
        status: "stopped",
        launchStarted: true,
        admission: {
          id: "held-1",
          bindingDigest: "a".repeat(64),
          status: "denied",
          firstExactHold: true,
        },
      });
      assert.equal(fixture.getObservations(), 0);
      const counts = fixture.getCounts();
      assert.deepEqual(
        yield* lifecycle.lookup(scope, {
          clientRequestId: "exact-key",
          environmentId: envelope.environmentId,
        }),
        {
          outcome: "known_no_effect",
          localTask: {
            taskId: derive.delegatedTaskNode({ commandId }),
            terminalStatus: "cancelled",
          },
          receiverThreadId: null,
          receiverRunId: null,
          stopDuty: "none",
        },
      );
      assert.deepEqual(fixture.getCounts(), counts);
      yield* close;
    }).pipe(Effect.provide(layer)),
);

it.effect("lookup verifies the derived task through the reservation write gap", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { lifecycle, close } = yield* fixture.create();
    const scope: McpThreadInvocationScope = {
      ...envelope.scope,
      capabilities: new Set(["orchestration"]),
      client: undefined,
      issuedAt: 0,
    };
    const intentEnvelope: Store.IntentEnvelope = {
      ...envelope,
      launch: {
        ...envelope.launch,
        delegatedFrom: {
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
          title: "Parent",
        },
      },
    };
    const input = { clientRequestId: "exact-key", environmentId: envelope.environmentId };
    fixture.blockReservationIndex();
    const submission = yield* lifecycle
      .submit(commandId, {}, intentEnvelope)
      .pipe(Effect.forkScoped);
    yield* Deferred.await(fixture.reservationVisible);
    assert.isNull((yield* fixture.store.get(commandId))?.taskId);
    assert.deepEqual(yield* lifecycle.lookup(scope, input), {
      outcome: "unknown",
      localTask: { taskId: derive.delegatedTaskNode({ commandId }), terminalStatus: null },
      receiverThreadId: null,
      receiverRunId: null,
      stopDuty: "none",
    });
    const err = yield* lifecycle.addFailureEvidence(
      scope,
      input,
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Reservation persistence failed.",
      }),
    );
    assert.equal(err.message, "Reservation persistence failed.");
    assert.deepEqual(err.delegationLookup, {
      ...input,
      taskId: derive.delegatedTaskNode({ commandId }),
    });
    assert.isNull(
      (yield* lifecycle.lookup(scope, { ...input, clientRequestId: "missing" })).localTask,
    );
    assert.deepEqual(fixture.getCounts().launches, 0);
    yield* Deferred.succeed(fixture.releaseReservation, undefined);
    yield* Fiber.join(submission);
    yield* close;
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
