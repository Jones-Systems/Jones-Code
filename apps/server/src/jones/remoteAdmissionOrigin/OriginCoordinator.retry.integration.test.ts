/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Review from "@t3tools/contracts/jones/remoteAdmissionReview";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { peerTransportFailures } from "../peerTransport/PeerMcpTransport.ts";
import * as Admission from "../remoteAdmission/RemoteAdmission.ts";
import { evidenceDigest } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { makePeerProtocol } from "../remoteAdmissionIntegration/PeerProtocol.ts";
import * as Intake from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import migrateAdmissions from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import migrateResults from "../persistence/Migrations/118_JonesRemoteAdmissionIntegration.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import { DependencyWakeCommit } from "../threadResultDependencies/DependencyCommit.ts";
import migration from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import * as Coordinator from "./OriginCoordinator.ts";
import * as Bindings from "./OriginPeerBindings.ts";
import * as Delivery from "./OriginDelivery.ts";
import {
  admitOriginWake,
  encodeIntent,
  intent,
  makeOriginStore,
  returnBinding,
  type ObservationRow,
} from "./OriginStore.ts";

const environmentId = EnvironmentId.make("receiver");
const timestamp = "2026-11-16T00:00:00.000Z";
const callerLimits: PeerMcpClient.PeerCallLimits = {
  runtimeMode: "auto-accept-edits",
  interactionMode: "default",
};
const peer: Bindings.OriginPeerBinding = {
  environmentId,
  generation: "generation-1",
  receiverSessionId: "session-1",
  peerLongPoll: false,
  limits: Bindings.protocolLimits,
};
const attempt: Review.RemoteAdmissionRetryAttempt = {
  attemptId: "attempt",
  rootAdmissionId: "root-admission",
  predecessorAdmissionId: "root-admission",
  childAdmissionId: "retry-admission",
  receiverEnvironmentId: environmentId,
  locator: "locator",
  state: "prepared",
  createdAt: timestamp,
  expiresAt: "2026-11-17T00:00:00.000Z",
  grantIntent: null,
};
const retryKey = `retry:${environmentId}:${attempt.attemptId}`;
const launchResult: Review.RemoteAdmissionLaunchResult = {
  outcome: "created",
  stages: {
    creation: "confirmed",
    availability: "available",
    initialMessage: "none",
    preparation: "ready",
    providerProgress: "unknown",
  },
  threadId: "created-thread",
  recordedAt: timestamp,
  reasonCode: "created",
};
const receiverScope: McpInvocationScope = {
  environmentId,
  requestNamespace: "client:session-1",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: {
    sessionId: peer.receiverSessionId,
    label: "origin",
    access: "full-access",
    linked: true,
  },
};
const decodeRegistration = Schema.decodeUnknownEffect(
  Review.RemoteAdmissionCapabilitiesRegisterInput,
);
const isPeerFailure = Schema.is(OrchestratorMcpFailure);
const asPeerFailure = (error: unknown) =>
  isPeerFailure(error)
    ? error
    : new OrchestratorMcpFailure({ code: "orchestration_error", message: String(error) });
const receiverFixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrateAdmissions;
  yield* migrateResults;
  yield* sql`CREATE TABLE auth_sessions(session_id TEXT PRIMARY KEY,subject TEXT,method TEXT,scopes TEXT,revoked_at TEXT,expires_at TEXT)`;
  for (const session of [peer.receiverSessionId, "other-session"])
    yield* sql`INSERT INTO auth_sessions VALUES(${session},'mcp-client','bearer-access-token','["orchestration:operate"]',NULL,'2099-01-01T00:00:00Z')`;
  const context = yield* Layer.build(
    Intake.layer.pipe(
      Layer.provideMerge(Admission.layerWithEvaluator(() => Effect.die("Unexpected evaluation"))),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ getCatalogSource: () => undefined })),
    ),
  );
  const admissions = Context.get(context, Admission.RemoteAdmission);
  const intake = Context.get(context, Intake.RemoteAdmissionIntake);
  return { protocol: makePeerProtocol(sql, admissions), prune: intake.resumeApproved };
});
const childEnvelope = {
  identity: { clientId: peer.receiverSessionId, linkId: null },
  operation: "t3_thread_launch",
  payload: { params: { clientRequestId: attempt.attemptId } },
  target: { projectId: "project", threadId: null, ...callerLimits },
  receiverPolicy: { enabled: true, revision: "initial", modelSelection: null },
};
const childBinding = evidenceDigest({ version: 1, envelope: childEnvelope });
const recordReceiverDispatch = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO jones_remote_admissions (id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,command_id,created_at,updated_at)
    VALUES (${attempt.childAdmissionId},${peer.receiverSessionId},${attempt.attemptId},${"b".repeat(64)},${childBinding},${JSON.stringify(childEnvelope)},'dispatched','child-command',${timestamp},${timestamp})`;
    yield* sql`INSERT INTO jones_remote_admission_results VALUES (${attempt.childAdmissionId},${JSON.stringify({ ok: true, value: {}, launchResult })})`;
    yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome,terminal_at,attempt_id)
    VALUES (${attempt.childAdmissionId},'success',${timestamp},${attempt.attemptId})`;
    yield* sql`INSERT INTO jones_remote_admission_attempts(attempt_id,root_admission_id,predecessor_admission_id,child_admission_id,
    session_id,command_key,fingerprint,locator,state,root_observation_key,observation_key,proof_digest,created_at,expires_at,terminal_at)
    VALUES (${attempt.attemptId},${attempt.rootAdmissionId},${attempt.predecessorAdmissionId},${attempt.childAdmissionId},
      ${peer.receiverSessionId},'command','fingerprint',${attempt.locator},'completed','root',${retryKey},'proof',${timestamp},${attempt.expiresAt},${timestamp})`;
  });
const memory = (seedRetry: boolean) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* migration;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jones_thread_result_fences (origin_environment_id TEXT, operation_id TEXT, generation INTEGER)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('waiter',NULL,NULL)`;
      yield* sql`CREATE TABLE synthetic_wake_receipts (command_id TEXT PRIMARY KEY, message_id TEXT UNIQUE)`;
      const store = makeOriginStore(sql);
      const root: ObservationRow = {
        observation_key: "root",
        peer_environment_id: environmentId,
        link_generation: peer.generation,
        session_id: peer.receiverSessionId,
        client_request_id: "original-key",
        receiver_namespace: "client:session-1",
        kind: "launch",
        root_observation_key: "root",
        predecessor_observation_key: null,
        admission_id: "root-admission",
        attempt_id: null,
        recovered_revision: null,
        return_binding_json: JSON.stringify({
          rootObservationKey: "root",
          originThreadId: "waiter",
          returnRouteKey: "root",
          waiterGeneration: 0,
          waiterRunId: null,
        }),
        intent_json: JSON.stringify({
          phase: "prepared",
          fingerprint: "root-digest",
          registered: true,
          acknowledged: false,
          limits: callerLimits,
        }),
        result_json: null,
        state: "intent",
        created_at: timestamp,
        updated_at: timestamp,
        terminal_at: null,
      };
      yield* sql.withTransaction(store.prepareInTransaction(root));
      yield* sql.withTransaction(
        store.completeLaunchInTransaction(
          root,
          { version: 1, kind: "refusal", code: "remote_admission_denied", message: "Refused" },
          timestamp,
        ),
      );
      if (seedRetry)
        yield* sql.withTransaction(
          store.prepareInTransaction({
            ...root,
            observation_key: retryKey,
            client_request_id: attempt.attemptId,
            receiver_namespace: "admission-retry:root-admission",
            kind: "retry",
            predecessor_observation_key: "root",
            admission_id: attempt.childAdmissionId,
            attempt_id: attempt.attemptId,
            intent_json: JSON.stringify({
              phase: "prepared",
              fingerprint: attempt.attemptId,
              registered: false,
              acknowledged: false,
              limits: callerLimits,
            }),
          }),
        );
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

const regression = (
  advanced: "claimed" | "completed",
  replaceOnReply = false,
  loseAck = false,
  recovery?:
    | "offline"
    | "expired"
    | "replaced"
    | "stopped"
    | "isolated"
    | "provisional"
    | "stopped-before-discovery",
  receiverMode?: "retention" | "upgrade",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = makeOriginStore(sql);
    const receiver = receiverMode === undefined ? undefined : yield* receiverFixture;
    const deniedRegistration = yield* Deferred.make<void>();
    const registrationsSeen: Array<Review.RemoteAdmissionCapabilitiesRegisterInput> = [];
    const longPoll = receiverMode === "upgrade";
    const binding = { ...peer, peerLongPoll: longPoll };
    const lostReply = yield* Deferred.make<void>();
    const lostAck = yield* Deferred.make<void>();
    const ackRetried = yield* Deferred.make<void>();
    let statusRead = yield* Deferred.make<void>();
    let remoteState: Review.RemoteAdmissionRetryAttempt["state"] = "prepared";
    let registeredKey: string | null = null;
    let generation =
      recovery === "replaced" || recovery === "stopped" ? "replacement" : peer.generation;
    let launches = 0;
    let acknowledgments = 0;
    let observations = 0;
    const lastObserved = {
      id: attempt.childAdmissionId,
      bindingDigest: receiver ? childBinding : "a".repeat(64),
      status: "dispatched" as const,
    };
    const registrations: Array<{
      arguments: Record<string, unknown>;
      expectedGeneration?: string;
      limits: PeerMcpClient.PeerCallLimits;
    }> = [];
    const stalled = EnvironmentId.make("stalled");
    let handshakes = 0;
    let capabilities = 0;
    const peers = PeerMcpClient.PeerMcpClient.of({
      call: (input) =>
        Effect.gen(function* () {
          let response: unknown;
          switch (input.tool) {
            case "orchestrator_capabilities":
              if (recovery === "offline" && ++capabilities === 1)
                return yield* peerTransportFailures.replyLost();
              response = {
                parentThreadId: null,
                inheritedProviderInstanceId: null,
                inheritedModel: null,
                runtimeMode: "full-access",
                interactionMode: "default",
                providers: [],
                features: {
                  appOwnedSubagents: true,
                  asyncPolling: true,
                  cancellation: true,
                  batchThreadCreation: true,
                  threadManagement: true,
                  incrementalThreadRead: true,
                  scheduledTasks: true,
                  maxBatchThreads: 10,
                  remoteAdmissionPeerStatusVersion: Review.REMOTE_ADMISSION_PEER_STATUS_VERSION,
                  remoteAdmissionRetryObservationVersion:
                    Review.REMOTE_ADMISSION_RETRY_OBSERVATION_VERSION,
                  remoteAdmissionCapabilitiesRegisterVersion:
                    Review.REMOTE_ADMISSION_CAPABILITIES_REGISTER_VERSION,
                },
              };
              break;
            case "t3_remote_admission_capabilities_register": {
              expect(input.expectedGeneration).toBe(generation);
              const registration = yield* decodeRegistration(input.arguments).pipe(Effect.orDie);
              response = receiver
                ? yield* receiver.protocol.registerCapabilities(receiverScope, registration).pipe(
                    Effect.tapError(() => Deferred.succeed(deniedRegistration, undefined)),
                    Effect.mapError(asPeerFailure),
                  )
                : registration;
              registrationsSeen.push(registration);
              break;
            }
            case "t3_remote_admission_attempt_register":
              registrations.push(input);
              expect(input.arguments).toEqual({
                attemptId: attempt.attemptId,
                observationKey: retryKey,
              });
              if (recovery === "isolated")
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Retry registration expired.",
                });
              if (recovery === "provisional") registeredKey = retryKey;
              if (registeredKey === null) {
                registeredKey = retryKey;
                // External receiver fixture: acceptance permits one claim, then loses its reply.
                remoteState = advanced;
                launches += 1;
                if (receiver) yield* recordReceiverDispatch(sql).pipe(Effect.orDie);
                yield* Deferred.succeed(lostReply, undefined);
                if (recovery === "offline") return yield* peerTransportFailures.replyLost();
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Accepted registration reply lost.",
                });
              }
              expect(registeredKey).toBe(input.arguments.observationKey);
              if (replaceOnReply) generation = "replacement";
              response = receiver
                ? yield* receiver.protocol
                    .registerAttempt(receiverScope, {
                      attemptId: attempt.attemptId,
                      observationKey: retryKey,
                    })
                    .pipe(Effect.mapError(asPeerFailure))
                : { attempt: { ...attempt, state: remoteState } };
              break;
            case "t3_remote_admission_peer_status":
              // Claimed/completed retries are absent from the discovery projection.
              response = {
                after: "peer:session-1:1",
                receiverEnvironmentId: environmentId,
                sessionId: "session-1",
                peerLongPoll: longPoll,
                serverNow: timestamp,
                grants: [],
                attempts: remoteState === "prepared" ? [attempt] : [],
                notices: [],
              };
              yield* Deferred.succeed(statusRead, undefined);
              break;
            case "t3_remote_admission_observe":
              expect(input.arguments).toEqual({ clientRequestId: "second-key" });
              observations += 1;
              response = { admission: null, result: launchResult };
              break;
            case "t3_remote_admission_ack":
              expect(input.arguments).toEqual({
                clientRequestId: "second-key",
                disposition: "delivered",
              });
              acknowledgments += 1;
              yield* Deferred.succeed(ackRetried, undefined);
              response = { acknowledged: true };
              break;
            default:
              return yield* Effect.die(`Unexpected tool: ${input.tool}`);
          }
          // oxlint-disable-next-line t3code/no-inline-schema-compile -- The generic caller supplies input.success per invocation; validate the unknown fixture response against that exact schema.
          return yield* Schema.decodeUnknownEffect(input.success)(response).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Invalid synthetic peer response.",
                }),
            ),
          );
        }),
    });
    const bindings = Layer.succeed(Bindings.OriginPeerBindings, {
      current: (id) =>
        Effect.suspend(() => {
          if (id === stalled) return Effect.never;
          if (recovery === "offline" && ++handshakes === 1)
            return Effect.fail(peerTransportFailures.unreachable("Asleep"));
          return Effect.succeed({ ...binding, generation });
        }),
      observeRetry: (_binding, attemptId, observationKey) =>
        Effect.gen(function* () {
          expect(attemptId).toBe("attempt");
          expect(observationKey).toBe(registeredKey);
          if (recovery === "provisional")
            return {
              admission: null,
              result: {
                outcome: "unknown" as const,
                stages: {
                  creation: "unknown" as const,
                  availability: "unknown" as const,
                  initialMessage: "unconfirmed" as const,
                  preparation: "unknown" as const,
                  providerProgress: "unknown" as const,
                },
                threadId: null,
                recordedAt: timestamp,
                reasonCode: "unknown",
              },
            };
          remoteState = "completed";
          observations += 1;
          if (receiver)
            return yield* receiver.protocol
              .observe(receiverScope, { attemptId, observationKey })
              .pipe(Effect.mapError(asPeerFailure));
          return {
            admission: {
              ...lastObserved,
              commandId: null,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            result: launchResult,
          };
        }),
      ackRetry: (_binding, attemptId, observationKey, disposition) =>
        Effect.gen(function* () {
          expect(attemptId).toBe("attempt");
          expect(observationKey).toBe(registeredKey);
          expect(disposition).toBe("delivered");
          acknowledgments += 1;
          if (receiver)
            yield* receiver.protocol
              .ack(receiverScope, { attemptId, observationKey, disposition })
              .pipe(Effect.mapError(asPeerFailure));
          if (loseAck && acknowledgments === 1) {
            yield* Deferred.succeed(lostAck, undefined);
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Accepted acknowledgement reply lost.",
            });
          }
          if (loseAck || longPoll) yield* Deferred.succeed(ackRetried, undefined);
        }),
    });
    // The external dispatch fixture commits the production wake hook and receipt
    // in one SQL transaction; it does not mock origin delivery state transitions.
    const orchestrator = Layer.mock(Orchestrator.OrchestratorV2)({
      ...unusedCorePorts(),
      dispatch: (command) =>
        Effect.gen(function* () {
          const commit = yield* DependencyWakeCommit;
          if (!commit || !("kind" in commit) || commit.kind !== "remote_admission_origin")
            return yield* Effect.die("Missing origin wake commit");
          expect(command.type).toBe("message.dispatch");
          if (command.type === "message.dispatch") {
            expect(command.text).toContain("preparation: ready");
            expect(command.text).toContain("reason: created");
          }
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO synthetic_wake_receipts VALUES (${command.commandId},${commit.messageId})`;
                yield* admitOriginWake(sql, commit);
              }),
            )
            .pipe(Effect.orDie);
          return { sequence: 1, storedEvents: [] };
        }),
    });
    const dependencies = Layer.mergeAll(
      bindings,
      Layer.succeed(PeerMcpClient.PeerMcpClient, peers),
      orchestrator,
      Layer.succeed(Delivery.OriginDelivery, {
        isSending: () => false,
        prepare: () => Effect.die("Unexpected launch preparation"),
        recorded: () => Effect.die("Unexpected launch read"),
        hasLaunchForCaller: () => Effect.die("Unexpected caller launch lookup"),
        assertUnfenced: () => Effect.die("Unexpected launch fence check"),
        pending: () => Effect.die("Unexpected launch transmission"),
        complete: () => Effect.die("Unexpected launch completion"),
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(7)),
      ),
    );
    const round = <E>(completed: Effect.Effect<void, E>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const coordinator = yield* Coordinator.OriginCoordinator;
          const changes = new Map<EnvironmentId, string | null>();
          if (recovery === "offline") changes.set(stalled, "unresponsive");
          if (recovery !== "expired") changes.set(environmentId, generation);
          yield* coordinator.reconcile(changes);
          yield* completed;
        }),
      ).pipe(Effect.provide(Layer.fresh(Coordinator.layer).pipe(Layer.provide(dependencies))));

    if (recovery === "offline") {
      // No link change, other caller or intent signal. A stalled first link
      // cannot prevent the second from recovering discovery and its follower.
      yield* round(
        Effect.gen(function* () {
          yield* TestClock.adjust(999);
          expect(handshakes).toBe(1);
          expect(capabilities).toBe(0);
          yield* TestClock.adjust(1);
          expect(capabilities).toBe(1);
          yield* TestClock.adjust(2_000);
          expect(capabilities).toBe(2);
          expect(yield* Deferred.isDone(statusRead)).toBe(true);
          expect(launches).toBe(1);
          yield* TestClock.adjust(5_000);
          expect((yield* store.get(retryKey))?.state).toBe("delivered");
          expect(acknowledgments).toBe(1);
          yield* TestClock.adjust(10_000);
          expect(capabilities).toBe(2);
          expect(launches).toBe(1);
        }),
      );
      return;
    }

    if (receiverMode === "upgrade" && receiver) {
      yield* TestClock.setTime(Date.parse(timestamp));
      yield* receiver.protocol.registerCapabilities(receiverScope, {
        coordinatorGeneration: peer.generation,
        versions: {
          peerProjection: Review.REMOTE_ADMISSION_PEER_STATUS_VERSION,
          retryObservation: Review.REMOTE_ADMISSION_RETRY_OBSERVATION_VERSION,
        },
      });
      yield* recordReceiverDispatch(sql);
      registeredKey = retryKey;
      remoteState = "completed";
      yield* store.updateIntent(retryKey, { registered: true }, timestamp);
      yield* round(Deferred.await(ackRetried).pipe(Effect.andThen(TestClock.adjust("1 second"))));
      expect(intent((yield* store.get(retryKey))!).acknowledged).toBe(true);
      expect((yield* store.get(retryKey))?.link_generation).toBe(peer.generation);
      expect(registrationsSeen[0]).toMatchObject({
        versions: { peerLongPoll: Review.REMOTE_ADMISSION_PEER_STATUS_VERSION },
      });
      expect(registrationsSeen[0]?.coordinatorGeneration).not.toBe(peer.generation);
      statusRead = yield* Deferred.make<void>();
      yield* round(Deferred.await(statusRead));
      expect(registrationsSeen).toEqual([registrationsSeen[0], registrationsSeen[0]]);
      expect(yield* sql`SELECT * FROM jones_remote_peer_capabilities`).toHaveLength(2);
      yield* sql`UPDATE auth_sessions SET revoked_at=${timestamp} WHERE session_id=${peer.receiverSessionId}`;
      yield* round(Deferred.await(deniedRegistration));
      expect(yield* sql`SELECT * FROM jones_remote_peer_capabilities`).toHaveLength(2);
      expect(yield* sql`SELECT * FROM synthetic_wake_receipts`).toHaveLength(1);
      expect(acknowledgments).toBe(1);
      expect(observations).toBe(1);
      expect(launches).toBe(0);
      return;
    }

    if (
      recovery === "isolated" ||
      recovery === "provisional" ||
      recovery === "stopped-before-discovery"
    ) {
      const root = (yield* store.get("root"))!;
      const binding = returnBinding(root);
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('second-waiter',NULL,NULL)`;
      yield* sql.withTransaction(
        store.prepareInTransaction({
          ...root,
          observation_key: "second",
          root_observation_key: "second",
          client_request_id: "second-key",
          admission_id: null,
          state: "pending",
          terminal_at: null,
          return_binding_json: JSON.stringify({
            ...binding,
            originThreadId: "second-waiter",
            rootObservationKey: "second",
            returnRouteKey: "second",
          }),
        }),
      );
      if (recovery === "stopped-before-discovery")
        yield* sql`INSERT INTO jones_thread_result_fences VALUES ('local-waiter','waiter',1)`;
      yield* round(Deferred.await(ackRetried));
      expect((yield* store.get("second"))?.state).toBe("delivered");
      if (recovery === "stopped-before-discovery") {
        expect(yield* store.get(retryKey)).toBeUndefined();
        expect(registrations).toEqual([]);
      } else expect((yield* store.get(retryKey))?.state).toBe("intent");
      expect(observations).toBe(1);
      expect(acknowledgments).toBe(1);
      expect(yield* sql`SELECT * FROM synthetic_wake_receipts`).toHaveLength(1);
      return;
    }
    if (recovery !== undefined) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* store.updateIntent(retryKey, { registered: true }, timestamp);
          yield* store.resolve(retryKey, launchResult, attempt.childAdmissionId, timestamp);
          if (recovery === "stopped")
            yield* sql`INSERT INTO jones_thread_result_fences VALUES ('local-waiter','waiter',1)`;
        }),
      );
      yield* round(Effect.void);
      yield* round(Effect.void);
      const stopped = recovery === "stopped";
      expect((yield* store.get(retryKey))?.state).toBe(stopped ? "suppressed" : "delivered");
      expect(yield* sql`SELECT * FROM synthetic_wake_receipts`).toHaveLength(stopped ? 0 : 1);
      expect(acknowledgments).toBe(0);
      return;
    }

    if (receiver) yield* TestClock.setTime(Date.parse(timestamp));
    yield* round(Deferred.await(lostReply));
    expect(intent((yield* store.get(retryKey))!).registered).toBe(false);
    expect(launches).toBe(1);
    if (receiver) {
      yield* TestClock.setTime(Date.parse(timestamp) + 31 * 86400_000);
      yield* receiver.prune();
      expect(yield* sql`SELECT * FROM jones_remote_admission_attempts`).toHaveLength(1);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toHaveLength(1);
    }
    // Rebuild all coordinator-local maps/fibers over the SAME retained SQL rows.
    statusRead = yield* Deferred.make<void>();
    yield* round(Deferred.await(loseAck ? lostAck : statusRead));
    expect(registrations.length).toBe(2);
    for (const registration of registrations) {
      expect(registration.expectedGeneration).toBe("generation-1");
      expect(registration.limits).toEqual(callerLimits);
    }
    if (replaceOnReply) {
      expect(intent((yield* store.get(retryKey))!).registered).toBe(false);
      expect(observations).toBe(0);
      expect(acknowledgments).toBe(0);
      expect((yield* sql`SELECT * FROM synthetic_wake_receipts`).length).toBe(0);
      return;
    }
    const delivered = (yield* store.get(retryKey))!;
    expect(delivered.state).toBe("delivered");
    expect(intent(delivered).registered).toBe(true);
    expect(intent(delivered).lastObserved).toEqual(lastObserved);
    expect(intent(delivered).acknowledged).toBe(!loseAck);
    if (receiver) {
      expect(delivered.result_json && JSON.parse(delivered.result_json)).toEqual(launchResult);
      yield* receiver.prune();
      expect(yield* sql`SELECT * FROM jones_remote_admission_attempts`).toHaveLength(0);
      expect(yield* sql`SELECT * FROM jones_remote_admissions`).toHaveLength(0);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toHaveLength(0);
      const exact = {
        attemptId: attempt.attemptId,
        observationKey: retryKey,
        disposition: "delivered",
      } as const;
      for (const [scope, input] of [
        [
          { ...receiverScope, client: { ...receiverScope.client!, sessionId: "other-session" } },
          exact,
        ],
        [receiverScope, { ...exact, attemptId: "other-attempt" }],
        [receiverScope, { ...exact, observationKey: "other-key" }],
        [receiverScope, { ...exact, disposition: "suppressed" as const }],
      ] as const) {
        const failure = yield* receiver.protocol.ack(scope, input).pipe(Effect.flip);
        expect(failure).toMatchObject({ code: "capability_denied" });
      }
    }
    expect(launches).toBe(1);
    expect(observations).toBe(1);
    expect(acknowledgments).toBe(1);
    expect((yield* sql`SELECT * FROM synthetic_wake_receipts`).length).toBe(1);
    // A further reload uses the committed delivery/ack facts, without another wake.
    statusRead = yield* Deferred.make<void>();
    const replayed = Deferred.await(loseAck ? ackRetried : statusRead);
    yield* round(
      receiver && loseAck ? replayed.pipe(Effect.andThen(TestClock.adjust(0))) : replayed,
    );
    expect(registrations.length).toBe(2);
    expect(launches).toBe(1);
    expect(acknowledgments).toBe(loseAck ? 2 : 1);
    expect((yield* sql`SELECT * FROM synthetic_wake_receipts`).length).toBe(1);
    if (receiver) {
      expect(intent((yield* store.get(retryKey))!).acknowledged).toBe(true);
      expect(yield* sql`SELECT * FROM jones_remote_admission_observation_acks`).toHaveLength(1);
    }
  }).pipe(Effect.scoped, Effect.provide(memory(recovery !== "stopped-before-discovery")));

it.effect.each(["running", "completed", "denied"] as const)(
  "a held launch (%s) wakes its caller once for the exact initial run or denial",
  (outcome) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeOriginStore(sql);
      const row = (yield* store.get("root"))!;
      const { inlineReply: _, ...original } = intent(row);
      yield* sql`UPDATE jones_remote_origin_observations
        SET state='pending', terminal_at=NULL, intent_json=${encodeIntent({ ...original, notifyOnCompletion: true })}
        WHERE observation_key='root'`;
      yield* store.observeAdmission(
        "root",
        {
          id: "root-admission",
          bindingDigest: "a".repeat(64),
          status: "held",
        },
        timestamp,
      );
      yield* store.observeAdmission(
        "root",
        {
          id: "root-admission",
          bindingDigest: "a".repeat(64),
          status: outcome === "denied" ? "denied" : "dispatched",
        },
        timestamp,
      );
      yield* store.resolve(
        "root",
        outcome === "denied"
          ? {
              ...launchResult,
              outcome: "refused",
              threadId: null,
              stages: { ...launchResult.stages, creation: "refused", initialMessage: "none" },
            }
          : {
              ...launchResult,
              stages: { ...launchResult.stages, initialMessage: "accepted" },
            },
        "root-admission",
        timestamp,
      );

      const finished = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const calls: string[] = [];
      const notices: { summary: string; outcome?: string }[] = [];
      const layer = Coordinator.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Delivery.OriginDelivery)({ isSending: () => false }),
            Layer.mock(Bindings.OriginPeerBindings)({ current: () => Effect.succeed(peer) }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.gen(function* () {
                  calls.push(input.tool);
                  expect(input.expectedGeneration).toBe(peer.generation);
                  expect(input.arguments.threadId).toBe(launchResult.threadId);
                  if (input.tool === "t3_thread_read") {
                    const item = {
                      visibility: "local",
                      sourceThreadId: launchResult.threadId,
                      type: "user_message",
                    };
                    return {
                      thread: { threadId: launchResult.threadId },
                      items: [
                        { ...item, messageId: "later-message", runId: "later-run" },
                        { ...item, messageId: launchResult.threadId, runId: "initial-run" },
                      ],
                    } as unknown as typeof input.success.Type;
                  }
                  expect(input.tool).toBe("t3_thread_wait");
                  expect(input.arguments.runId).toBe("initial-run");
                  yield* Deferred.succeed(waiting, undefined);
                  if (outcome === "running") yield* Deferred.await(finished);
                  return {
                    threadId: launchResult.threadId,
                    runId: "initial-run",
                    timedOut: false,
                    status: "completed",
                  } as unknown as typeof input.success.Type;
                }),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts(),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const commit = yield* DependencyWakeCommit;
                  if (!commit || !("kind" in commit) || commit.kind !== "remote_admission_origin")
                    return yield* Effect.die("Missing origin wake commit");
                  if (command.type !== "message.dispatch")
                    return yield* Effect.die("Unexpected command");
                  if (command.notification) notices.push(command.notification);
                  yield* sql
                    .withTransaction(
                      sql`INSERT INTO synthetic_wake_receipts VALUES (${command.commandId},${commit.messageId})`.pipe(
                        Effect.andThen(admitOriginWake(sql, commit)),
                      ),
                    )
                    .pipe(Effect.orDie);
                  yield* Deferred.succeed(delivered, undefined);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(7)),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const coordinator = yield* Coordinator.OriginCoordinator;
        yield* coordinator.reconcile(new Map());
        if (outcome === "running") {
          expect(yield* Deferred.isDone(waiting)).toBe(true);
          expect(yield* Deferred.isDone(delivered)).toBe(false);
          yield* coordinator.reconcile(new Map());
          yield* Deferred.succeed(finished, undefined);
        }
        yield* Deferred.await(delivered);
        yield* coordinator.reconcile(new Map());
        expect(calls).toEqual(outcome === "denied" ? [] : ["t3_thread_read", "t3_thread_wait"]);
        expect(notices).toMatchObject([
          {
            summary:
              outcome === "denied" ? "Linked launch result: refused" : "Launched thread completed",
            outcome: outcome === "denied" ? "failed" : "completed",
          },
        ]);
        expect(yield* sql`SELECT * FROM synthetic_wake_receipts`).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(memory(false))),
);

it.effect.each(["claimed", "completed"] as const)(
  "reconciles a lost accepted registration after %s and origin restart without discovery",
  (state) => regression(state),
);
it.effect(
  "replacement during retained retry registration fences local confirmation, wake and ack",
  () => regression("completed", true),
);
it.effect("retrying a lost wake acknowledgement commits only one wake receipt", () =>
  regression("completed", false, true),
);

it.effect.each([false, true])(
  "retains a retry with the origin offline past 30 days (lost ack reply: %s)",
  (loseAck) => regression("completed", false, loseAck, undefined, "retention"),
);

it.effect("a peer capability upgrade resumes a pending observation on the original link", () =>
  regression("completed", false, false, undefined, "upgrade"),
);

it.effect.each(["expired", "replaced", "stopped", "isolated", "provisional"] as const)(
  "retains origin delivery when its peer or another row is %s",
  (recovery) => regression("completed", false, false, recovery),
);

it.effect("delivers a second waiter's result when Stop fences a newly discovered retry", () =>
  regression("completed", false, false, "stopped-before-discovery"),
);

it.effect(
  "a stalled peer cannot block recovery from offline discovery and a dropped follower",
  () => regression("completed", false, false, "offline"),
);
