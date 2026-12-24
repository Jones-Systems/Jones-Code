import { assert, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ImportedFixture from "../importedHistory/ImportedHistoryFixture.testkit.ts";
import * as Conflicts from "./CheckoutConflictIntegration.ts";
import * as NativeSqlite from "../nativeCreation/NativeCreationRepositorySqlite.ts";
import * as Physical from "../nativeCreation/NativeWorkspacePhysicalPorts.ts";
import * as Workspace from "../nativeCreation/NativeCreationWorkspacePreparation.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import { makeCommitFixture } from "./CheckoutCommit.testkit.ts";
import { withActiveEffectClaim } from "../workspaceLifecycle/ActiveEffectClaim.ts";
import * as CheckoutIntent from "./CheckoutIntent.ts";
import * as Preparation from "./CheckoutPreparation.ts";
import * as Commit from "./CheckoutCommit.ts";
import * as CheckoutTarget from "./CheckoutTarget.ts";
import * as Repository from "./OrdinaryCheckoutSqlite.ts";
import * as OrdinaryCheckout from "./OrdinaryCheckout.ts";
import {
  CheckoutError,
  operationId,
  digest,
  type Admission,
  type Binding,
  type Source,
} from "./CheckoutProtocol.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "synthetic" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is excluded from accepted-intent tests"),
} as ProviderAdapterShape;
class ObservationState extends Context.Service<
  ObservationState,
  {
    readonly published: Ref.Ref<number>;
    readonly calls: Ref.Ref<number>;
    readonly preflights: Ref.Ref<number>;
    readonly commits: Ref.Ref<number>;
    readonly physical: Ref.Ref<readonly { kind: string; insideTransaction: boolean }[]>;
    readonly unavailable: Ref.Ref<boolean>;
  }
>()("t3/jones/ordinaryCheckout/CheckoutIntent.integration.test/ObservationState") {}
const observationState = Layer.effect(
  ObservationState,
  Effect.gen(function* () {
    return {
      published: yield* Ref.make(0),
      calls: yield* Ref.make(0),
      preflights: yield* Ref.make(0),
      commits: yield* Ref.make(0),
      physical: yield* Ref.make<readonly { kind: string; insideTransaction: boolean }[]>([]),
      unavailable: yield* Ref.make(false),
    };
  }),
);
const database = SqlitePersistence.layerMemory;
const recordPhysical = (kind: string) =>
  Effect.gen(function* () {
    const state = yield* ObservationState;
    const sql = yield* SqlClient.SqlClient;
    const insideTransaction = Option.isSome(yield* Effect.serviceOption(sql.transactionService));
    yield* Ref.update(state.physical, (calls) => [...calls, { kind, insideTransaction }]);
    if (yield* Ref.get(state.unavailable))
      return yield* new CheckoutError({ reason: "unavailable" });
  });
const observation = Layer.effect(
  CheckoutTarget.CheckoutTargetObservation,
  Effect.gen(function* () {
    const state = yield* ObservationState;
    const sql = yield* SqlClient.SqlClient;
    const record = (kind: string) =>
      recordPhysical(kind).pipe(
        Effect.provideService(ObservationState, state),
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    return CheckoutTarget.CheckoutTargetObservation.of({
      directory: (path) =>
        Effect.gen(function* () {
          yield* Ref.update(state.calls, (n) => n + 1);
          yield* record("directory");
          return { realPath: path, identity: { version: 1, device: "1", inode: path, birth: "1" } };
        }),
      git: () => record("git").pipe(Effect.as(null)),
    });
  }),
).pipe(Layer.provide(observationState), Layer.provide(database));
const repository = Repository.layer.pipe(Layer.provide(database), Layer.provide(NodePath.layer));
const targets = CheckoutTarget.layer.pipe(
  Layer.provide(observation),
  Layer.provide(NodePath.layer),
  Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/synthetic-home")),
);
const files = Layer.effect(
  Physical.NativeWorkspaceFileObservation,
  Effect.gen(function* () {
    const state = yield* ObservationState;
    const sql = yield* SqlClient.SqlClient;
    return Physical.NativeWorkspaceFileObservation.of({
      inspect: (path) =>
        recordPhysical("inspect").pipe(
          Effect.provideService(ObservationState, state),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
              new Workspace.NativeWorkspaceError({
                code: "unavailable",
                message: "Synthetic observation unavailable",
              }),
          ),
          Effect.as({ realPath: path, birth: "synthetic-birth", kind: "directory" as const }),
        ),
      readFile: () => Effect.succeed(""),
    });
  }),
).pipe(Layer.provide(observationState), Layer.provide(database));
const conflicts = Conflicts.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      repository,
      NativeSqlite.layer.pipe(Layer.provide(database)),
      Receipts.layer.pipe(Layer.provide(database)),
      database,
      NodePath.layer,
      observation,
      files,
    ),
  ),
);
const observedConflicts = Layer.effect(
  Conflicts.CheckoutConflictIntegration,
  Effect.gen(function* () {
    const service = yield* Conflicts.CheckoutConflictIntegration;
    const state = yield* ObservationState;
    return {
      ...service,
      prepareOrdinary: (inputs: readonly Conflicts.OrdinaryPreflight[]) =>
        Effect.gen(function* () {
          yield* Ref.update(state.preflights, (n) => n + 1);
          const commit = yield* service.prepareOrdinary(inputs);
          const observedCommit: Conflicts.CommitOrdinary = (final) =>
            Ref.update(state.commits, (n) => n + 1).pipe(Effect.andThen(commit(final)));
          return observedCommit;
        }),
    };
  }),
).pipe(Layer.provide(conflicts), Layer.provide(observationState));
// These older immediate/queue cases never own materialization. The external
// physical custody port refuses it; command acceptance is the real sink issuer.
const preparation = Preparation.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      database,
      repository,
      targets,
      observedConflicts,
      Layer.succeed(Preparation.CheckoutPreparationCustody, {
        checkOutside: () => Effect.fail(new CheckoutError({ reason: "unavailable" })),
        checkReleaseOutside: () => Effect.fail(new CheckoutError({ reason: "unavailable" })),
        checkLocal: () => Effect.fail(new CheckoutError({ reason: "unavailable" })),
        checkResult: () => Effect.fail(new CheckoutError({ reason: "unavailable" })),
      }),
    ),
  ),
);
const intent = CheckoutIntent.layer.pipe(
  Layer.provide(Layer.mergeAll(database, repository, targets, observedConflicts, preparation)),
);
const observedStore = Layer.effect(
  EventStore.EventStoreV2,
  Effect.gen(function* () {
    const store = yield* EventStore.EventStoreV2;
    const observation = yield* ObservationState;
    return {
      ...store,
      publishCommitted: (events: Parameters<typeof store.publishCommitted>[0]) =>
        Ref.update(observation.published, (n) => n + events.length).pipe(
          Effect.andThen(store.publishCommitted(events)),
        ),
    };
  }),
).pipe(Layer.provide(EventStore.layer), Layer.provide(observationState));
const testLayer = Layer.mergeAll(
  database,
  observationState,
  repository,
  intent,
  ProjectionStore.layer.pipe(Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "ordinary-checkout-intent" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: database,
      runEffectWorker: false,
      checkoutIntentLayer: intent,
      eventStoreLayer: observedStore,
    },
  ),
);
const threadId = ThreadId.make("ordinary-thread");
const now = "2026-10-18T00:00:00.000Z";
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES('ordinary-project','Synthetic','/ordinary','[]',${now},${now})`;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-ordinary"),
    threadId,
    projectId: ProjectId.make("ordinary-project"),
    title: "Synthetic",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return orchestrator;
});
// A receipt replay reads its events back from storage, where decoding fills schema
// defaults that the accepted in-memory events can omit; compare their stored form.
const StoredEvents = Schema.Array(OrchestrationV2StoredEvent);
const encodeStoredEvents = Schema.encodeSync(StoredEvents);
const decodeStoredEvents = Schema.decodeSync(StoredEvents);
const storedForm = <A extends { readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent> }>(
  result: A,
) => ({ ...result, storedEvents: decodeStoredEvents(encodeStoredEvents(result.storedEvents)) });
const command = {
  type: "message.dispatch",
  commandId: CommandId.make("ordinary-message"),
  threadId,
  messageId: MessageId.make("ordinary-message-id"),
  text: "Synthetic accepted intent",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  dispatchMode: { type: "start_immediately" },
} as const;
const state = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    foreign: yield* sql`SELECT * FROM native_creation_intents ORDER BY claim_id`,
    events: yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`,
    receipts: yield* sql`SELECT * FROM orchestration_command_receipts ORDER BY command_id`,
    threads: yield* sql`SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id`,
    runs: yield* sql`SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id`,
    messages: yield* sql`SELECT * FROM orchestration_v2_projection_messages ORDER BY message_id`,
    providerThreads:
      yield* sql`SELECT * FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`,
    effects: yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
    owners: yield* sql`SELECT * FROM jones_ordinary_checkout_owners ORDER BY checkout_key`,
    admissions: yield* sql`SELECT * FROM jones_ordinary_checkout_admissions ORDER BY admission_id`,
    links: yield* sql`SELECT * FROM jones_ordinary_checkout_effect_links ORDER BY effect_id`,
    uses: yield* sql`SELECT * FROM jones_ordinary_checkout_uses ORDER BY operation_id`,
    lifecycle:
      yield* sql`SELECT * FROM jones_ordinary_checkout_lifecycle_events ORDER BY operation_id,ordinal`,
  };
});

it.effect(
  "real Orchestrator atomically accepts null-path intent and replays before physical observation",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      yield* seedForeign;
      const result = yield* orchestrator.dispatch(command);
      const accepted = yield* state;
      assert.lengthOf(accepted.owners, 1);
      assert.lengthOf(accepted.admissions, 1);
      assert.lengthOf(accepted.links, 1);
      assert.equal(accepted.owners[0]!.checkout_key, "/ordinary");
      const observation = yield* ObservationState;
      const calls = yield* Ref.get(observation.calls);
      const preflights = yield* Ref.get(observation.preflights);
      assert.equal(preflights, 1);
      yield* Ref.set(observation.physical, []);
      yield* Ref.set(observation.unavailable, true);
      assert.deepEqual(
        storedForm(yield* orchestrator.dispatch(command)),
        storedForm({ ...result, replayed: true as const }),
      );
      assert.equal(yield* Ref.get(observation.calls), calls);
      assert.equal(yield* Ref.get(observation.preflights), preflights);
      assert.deepEqual(yield* Ref.get(observation.physical), []);
      assert.deepEqual(yield* state, accepted);
      assert.isTrue(
        Exit.isFailure(
          yield* orchestrator
            .dispatch({ ...command, text: "Reused ID, changed content" })
            .pipe(Effect.exit),
        ),
      );
      assert.equal(yield* Ref.get(observation.calls), calls);
      assert.equal(yield* Ref.get(observation.preflights), preflights);
      assert.deepEqual(yield* Ref.get(observation.physical), []);
      assert.deepEqual(yield* state, accepted);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["jones_ordinary_checkout_admissions", "jones_ordinary_checkout_effect_links"])(
  "real EventSink rolls back upstream and Jones writes on %s failure",
  (table) =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(
        `CREATE TRIGGER synthetic_acceptance_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'synthetic acceptance failure'); END`,
      );
      const before = yield* state;
      const published = yield* Ref.get((yield* ObservationState).published);
      assert.isTrue(Exit.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.exit)));
      assert.deepEqual(yield* state, before);
      assert.equal(yield* Ref.get((yield* ObservationState).published), published);
      yield* sql`DROP TRIGGER synthetic_acceptance_failure`;
      yield* orchestrator.dispatch(command);
      assert.lengthOf((yield* state).admissions, 1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["queue_after_active", "defer_start"] as const)(
  "records %s reservation before any provider use",
  (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      yield* orchestrator.dispatch({ ...command, dispatchMode: { type: mode } });
      const accepted = yield* state;
      assert.lengthOf(accepted.admissions, 1);
      assert.lengthOf(accepted.owners, 1);
      assert.lengthOf(accepted.uses, 0);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("historical receipt stays replay-only and an orphan Jones acceptance refuses", () =>
  Effect.gen(function* () {
    const orchestrator = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const historical = {
      type: "thread.metadata.update",
      commandId: CommandId.make("historical-title"),
      threadId,
      title: "Historical title",
    } as const;
    yield* orchestrator.dispatch(historical);
    const before = yield* state;
    yield* Ref.set((yield* ObservationState).unavailable, true);
    yield* orchestrator.dispatch(historical);
    assert.deepEqual(yield* state, before);
    yield* Ref.set((yield* ObservationState).unavailable, false);
    yield* orchestrator.dispatch(command);
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id=${command.commandId}`;
    const orphan = yield* state;
    assert.isTrue(Exit.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.exit)));
    assert.deepEqual(yield* state, orphan);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a direct EventSink retry validates content without target acquisition", () =>
  Effect.gen(function* () {
    const orchestrator = yield* seed;
    const accepted = yield* orchestrator.dispatch(command);
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const rows = yield* sql<{
      accepted_at: string;
    }>`SELECT accepted_at FROM orchestration_command_receipts WHERE command_id=${command.commandId}`;
    yield* seedForeign;
    const before = yield* state;
    const observation = yield* ObservationState;
    const preflights = yield* Ref.get(observation.preflights);
    yield* Ref.set(observation.physical, []);
    yield* Ref.set(observation.unavailable, true);
    const input = {
      commandId: command.commandId,
      threadId,
      commandType: command.type,
      acceptedAt: DateTime.makeUnsafe(rows[0]!.accepted_at),
      ordinaryCheckoutCommand: command,
      events: [],
      effects: [],
    };
    const replay = yield* sink.commitCommand(input);
    assert.equal(replay.receipt.resultSequence, accepted.sequence);
    assert.isFalse(replay.committed);
    assert.isTrue(
      Exit.isFailure(
        yield* sink
          .commitCommand({
            ...input,
            ordinaryCheckoutCommand: { ...command, type: "thread.delete" },
          })
          .pipe(Effect.exit),
      ),
    );
    assert.deepEqual(yield* state, before);
    assert.equal(yield* Ref.get(observation.preflights), preflights);
    assert.deepEqual(yield* Ref.get(observation.physical), []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "derived checkpoint without a live use refuses and rolls back the real terminal transaction",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      yield* orchestrator.dispatch(command);
      const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
        threadId,
      );
      const run = projection.runs[0]!;
      const sink = yield* EventSink.EventSinkV2;
      const before = yield* state;
      const result = yield* sink
        .writeWithEffects({
          commandId: CommandId.make("synthetic-checkpoint"),
          events: [
            {
              id: EventId.make("synthetic-terminal"),
              type: "run.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...run, status: "completed" },
            },
          ],
          effects: [
            {
              id: "synthetic-checkpoint",
              commandId: CommandId.make("synthetic-checkpoint"),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: CheckpointScopeId.make("synthetic-scope"),
              },
            },
          ],
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.deepEqual(yield* state, before);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("scheduled dispatch reaches the same transactional acceptance seam", () =>
  Effect.gen(function* () {
    const orchestrator = yield* seed;
    yield* orchestrator.dispatch({
      ...command,
      scheduledTaskId: ScheduledTaskId.make("synthetic-schedule"),
    });
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions`;
    assert.equal(rows[0]!.origin_kind, "scheduled");
    assert.equal(rows[0]!.request_id, "synthetic-schedule");
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["writeWithEffects", "writeIfRunCurrent"] as const)(
  "%s commits checkpoint link and terminal event using an existing synthetic use, without a synthetic command receipt",
  (method) =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      yield* orchestrator.dispatch(command);
      const sql = yield* SqlClient.SqlClient;
      const admission =
        (yield* sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions`)[0]!;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const claim = yield* outbox.claimNext({
        workerId: "synthetic-worker",
      });
      assert.isTrue(Option.isSome(claim));
      if (Option.isNone(claim)) return;
      const source: Source = {
        kind: "outbox_process_v2",
        commandId: claim.value.commandId,
        threadId: claim.value.threadId,
        runId: "runId" in claim.value.request ? claim.value.request.runId : null,
        claimedAt: claim.value.updatedAt,
        requestDigest: digest(claim.value.request),
        effectId: claim.value.id,
        workerId: "synthetic-worker",
        attempt: claim.value.attemptCount,
      };
      const binding: Binding = {
        version: 1,
        operationId: operationId(admission.admission_id, source),
        admissionId: admission.admission_id,
        executor: "outbox",
        issuerId: "synthetic-executor",
        source,
        relation: {
          runId: admission.run_id,
          attemptId: admission.attempt_id,
          nodeId: admission.node_id,
          messageId: admission.message_id,
          checkpointScopeId: admission.checkpoint_scope_id,
        },
        provider: null,
      };
      // This test owns a synthetic executor port; it proves SQL handoff, not DC-C issuance or retirement.
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      yield* (yield* OrdinaryCheckout.OrdinaryCheckout)
        .reserve({
          admissionId: admission.admission_id,
          source,
          now: observedAt,
          binding,
          evidence: {
            version: 1,
            issuerId: "synthetic-executor",
            reference: "synthetic-claim",
            outcome: "active",
            coverage: "complete",
            observedAt,
          },
        })
        .pipe(
          Effect.provideService(OrdinaryCheckout.CheckoutExecutorAuthority, {
            assertCurrent: () => Effect.void,
            reconcile: () => Effect.void,
          }),
        );
      const run = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(threadId))
        .runs[0]!;
      const sink = yield* EventSink.EventSinkV2;
      const input = {
        commandId: CommandId.make("terminal-checkpoint"),
        events: [
          {
            id: EventId.make("terminal-checkpoint-event"),
            type: "run.updated" as const,
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...run, status: "completed" as const },
          },
        ],
        effects: [
          {
            id: "terminal-checkpoint-effect",
            commandId: CommandId.make("terminal-checkpoint"),
            threadId,
            request: {
              type: "checkpoint.capture" as const,
              runId: run.id,
              scopeId: CheckpointScopeId.make("synthetic-scope"),
            },
          },
        ],
      };
      const write =
        method === "writeWithEffects"
          ? sink.writeWithEffects(input).pipe(Effect.asVoid)
          : Effect.gen(function* () {
              if (run.activeAttemptId === null)
                return yield* Effect.die(
                  "Synthetic run requires an attempt for current-run hook coverage",
                );
              return yield* sink
                .writeIfRunCurrent({
                  ...input,
                  threadId,
                  runId: run.id,
                  activeAttemptId: run.activeAttemptId,
                  expectedStatus: run.status,
                })
                .pipe(Effect.asVoid);
            });
      const derivedWrite = withActiveEffectClaim(outbox, claim.value, 1_000, false, (liveClaim) =>
        write.pipe(
          Effect.provideService(Commit.DerivedExecution, {
            // The existing fixture's synthetic executor owns runtime custody. The
            // source effect claim is real; no receipt/status SELECT issues authority.
            assertCurrent: (operation) =>
              liveClaim
                .use((current) =>
                  Effect.gen(function* () {
                    if (
                      binding.admissionId !== admission.admission_id ||
                      current.id !== source.effectId ||
                      current.commandId !== source.commandId ||
                      current.threadId !== source.threadId ||
                      current.attemptCount !== source.attempt ||
                      digest(current.request) !== source.requestDigest ||
                      operation.effects.some(
                        (effect) =>
                          effect.threadId !== threadId ||
                          !("runId" in effect.request) ||
                          effect.request.runId !== run.id,
                      )
                    )
                      return yield* new CheckoutError({ reason: "identity" });
                  }),
                )
                .pipe(Effect.mapError((cause) => new CheckoutError({ reason: "identity", cause }))),
          }),
        ),
      );
      const before = yield* state;
      const published = yield* Ref.get((yield* ObservationState).published);
      yield* sql`CREATE TRIGGER synthetic_derived_failure AFTER INSERT ON jones_ordinary_checkout_effect_links BEGIN SELECT RAISE(ABORT, 'synthetic derived failure'); END`;
      assert.isTrue(Exit.isFailure(yield* derivedWrite.pipe(Effect.exit)));
      assert.deepEqual(yield* state, before);
      assert.equal(yield* Ref.get((yield* ObservationState).published), published);
      yield* sql`DROP TRIGGER synthetic_derived_failure`;
      yield* derivedWrite;
      const after = yield* state;
      assert.lengthOf(after.links, before.links.length + 1);
      assert.lengthOf(after.receipts, before.receipts.length);
      assert.equal(
        (yield* sql<{
          status: string;
        }>`SELECT status FROM orchestration_v2_projection_runs WHERE run_id=${run.id}`)[0]!.status,
        "completed",
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["jones_ordinary_checkout_effect_links", "jones_imported_history_outcomes"])(
  "imported-history acceptance commits its choice and ordinary admission in the same transaction (%s rollback)",
  (failureTable) =>
    Effect.gen(function* () {
      yield* ImportedFixture.setup;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sink.write({
        events: [
          {
            id: EventId.make("ordinary-import-attempt"),
            type: "run-attempt.created",
            threadId: ImportedFixture.threadId,
            occurredAt: ImportedFixture.now,
            payload: {
              id: ImportedFixture.run.activeAttemptId,
              runId: ImportedFixture.runId,
              attemptOrdinal: 1,
              rootNodeId: ImportedFixture.run.rootNodeId,
              providerInstanceId: instanceId,
              providerThreadId: ImportedFixture.providerThreadId,
              providerTurnId: null,
              reason: "initial",
              status: "pending",
              startedAt: null,
              completedAt: null,
            },
          },
          {
            id: EventId.make("ordinary-import-node"),
            type: "node.updated",
            threadId: ImportedFixture.threadId,
            occurredAt: ImportedFixture.now,
            payload: {
              id: ImportedFixture.run.rootNodeId,
              threadId: ImportedFixture.threadId,
              runId: ImportedFixture.runId,
              parentNodeId: null,
              rootNodeId: ImportedFixture.run.rootNodeId,
              kind: "root_turn",
              status: "pending",
              countsForRun: true,
              providerThreadId: ImportedFixture.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: null,
              completedAt: null,
            },
          },
        ],
      });
      const review = yield* sink.reviewImportedHistory!({
        threadId: ImportedFixture.threadId,
        delivery: ImportedFixture.delivery,
        principal: ImportedFixture.principal,
        targetCapabilities: ImportedFixture.capabilities,
      });
      assert.equal(review.status, "available");
      const importedCommand = {
        type: "thread.imported-history.start" as const,
        commandId: CommandId.make("ordinary-import"),
        threadId: ImportedFixture.threadId,
        delivery: ImportedFixture.delivery,
        reviewedBasis: review.reviewedBasis!,
      };
      const input = {
        commandId: importedCommand.commandId,
        threadId: importedCommand.threadId,
        commandType: importedCommand.type,
        acceptedAt: ImportedFixture.now,
        importedHistory: {
          command: importedCommand,
          principal: ImportedFixture.principal,
          targetCapabilities: ImportedFixture.capabilities,
        },
        events: [
          {
            id: EventId.make("ordinary-import-start"),
            type: "run.updated" as const,
            threadId: importedCommand.threadId,
            occurredAt: ImportedFixture.now,
            payload: { ...ImportedFixture.run, status: "starting" as const, queueHeld: false },
          },
        ],
        effects: [
          {
            id: "ordinary-import-effect",
            commandId: importedCommand.commandId,
            threadId: importedCommand.threadId,
            request: { type: "provider-turn.start" as const, runId: ImportedFixture.runId },
          },
        ],
      };
      const before = yield* state;
      yield* sql.unsafe(
        `CREATE TRIGGER synthetic_import_failure BEFORE INSERT ON ${failureTable} BEGIN SELECT RAISE(ABORT, 'synthetic import failure'); END`,
      );
      assert.isTrue(Exit.isFailure(yield* sink.commitCommand(input).pipe(Effect.exit)));
      assert.deepEqual(yield* state, before);
      assert.lengthOf(yield* sql`SELECT * FROM jones_imported_history_choices`, 0);
      assert.lengthOf(yield* sql`SELECT * FROM jones_imported_history_outcomes`, 0);
      yield* sql`DROP TRIGGER synthetic_import_failure`;
      const accepted = yield* sink.commitCommand(input);
      assert.equal(accepted.receipt.status, "accepted");
      assert.lengthOf((yield* state).admissions, 1);
      assert.lengthOf(yield* sql`SELECT * FROM jones_imported_history_outcomes`, 1);
      yield* Ref.set((yield* ObservationState).unavailable, true);
      assert.isFalse((yield* sink.commitCommand(input)).committed);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a pending same-owner admission fences a second command without changing either owner or upstream state",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      yield* orchestrator.dispatch(command);
      const before = yield* state;
      assert.isTrue(
        Exit.isFailure(
          yield* orchestrator
            .dispatch({
              ...command,
              commandId: CommandId.make("second-command"),
              messageId: MessageId.make("second-message"),
              dispatchMode: { type: "queue_after_active" },
            })
            .pipe(Effect.exit),
        ),
      );
      assert.deepEqual(yield* state, before);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("transaction authority refuses acceptance outside EventSink's SQL transaction", () =>
  Effect.gen(function* () {
    yield* seed;
    const service = yield* CheckoutIntent.CheckoutIntent;
    const prepared = yield* service.prepare({ command, threadId, events: [], effects: [] });
    assert.isTrue(Exit.isFailure(yield* service.validate(prepared).pipe(Effect.exit)));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a parent receipt atomically admits a newly born delegated child subject", () =>
  Effect.gen(function* () {
    const orchestrator = yield* seed;
    yield* orchestrator.dispatch(command);
    const sql = yield* SqlClient.SqlClient;
    const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
      threadId,
    );
    const parentRun = projection.runs[0]!;
    const childId = ThreadId.make("delegated-child");
    const childProject = ProjectId.make("delegated-project");
    const childProviderId = ProviderThreadId.make("delegated-provider-thread");
    const childRunId = RunId.make("delegated-run");
    const childMessageId = MessageId.make("delegated-message");
    const at = yield* DateTime.now;
    yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES(${childProject},'Synthetic child','/delegated','[]',${now},${now})`;
    const delegated = {
      type: "delegated_task.request" as const,
      commandId: CommandId.make("delegated-request"),
      parentThreadId: threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Synthetic child task",
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    const child = {
      ...projection.thread,
      id: childId,
      projectId: childProject,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "subagent" as const,
        rootThreadId: threadId,
      },
      createdAt: at,
      updatedAt: at,
    };
    const run = {
      ...parentRun,
      id: childRunId,
      providerThreadId: childProviderId,
      threadId: childId,
      rootNodeId: null,
      activeAttemptId: null,
      userMessageId: childMessageId,
    };
    const input = {
      commandId: delegated.commandId,
      threadId,
      commandType: delegated.type,
      ordinaryCheckoutCommand: delegated,
      acceptedAt: at,
      events: [
        {
          id: EventId.make("delegated-birth"),
          type: "thread.created" as const,
          threadId: childId,
          occurredAt: at,
          payload: child,
        },
        {
          id: EventId.make("delegated-provider-birth"),
          type: "provider-thread.updated" as const,
          threadId: childId,
          occurredAt: at,
          payload: {
            ...projection.providerThreads[0]!,
            id: childProviderId,
            appThreadId: childId,
            providerSessionId: null,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          id: EventId.make("delegated-message-birth"),
          type: "message.updated" as const,
          threadId: childId,
          occurredAt: at,
          payload: {
            ...projection.messages[0]!,
            id: childMessageId,
            threadId: childId,
            runId: childRunId,
            nodeId: null,
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          id: EventId.make("delegated-run-birth"),
          type: "run.created" as const,
          threadId: childId,
          occurredAt: at,
          payload: run,
        },
      ],
      effects: [
        {
          id: "delegated-effect",
          commandId: delegated.commandId,
          threadId: childId,
          request: { type: "provider-turn.start" as const, runId: childRunId },
        },
      ],
    };
    const sink = yield* EventSink.EventSinkV2;
    const before = yield* state;
    yield* sql`CREATE TRIGGER synthetic_child_failure BEFORE INSERT ON jones_ordinary_checkout_effect_links WHEN NEW.effect_id='delegated-effect' BEGIN SELECT RAISE(ABORT, 'synthetic child failure'); END`;
    assert.isTrue(Exit.isFailure(yield* sink.commitCommand(input).pipe(Effect.exit)));
    assert.deepEqual(yield* state, before);
    yield* sql`DROP TRIGGER synthetic_child_failure`;
    const accepted = yield* sink.commitCommand(input);
    const admissions =
      yield* sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions WHERE command_id=${delegated.commandId}`;
    assert.lengthOf(admissions, 1);
    assert.equal(admissions[0]!.receipt_thread_id, threadId);
    assert.equal(admissions[0]!.subject_thread_id, childId);
    assert.equal(admissions[0]!.origin_kind, "delegated");
    const [birthRow] = yield* sql<{
      event_id: string;
      sequence: number;
    }>`SELECT event_id,sequence FROM orchestration_events WHERE stream_id=${childId} AND event_type='thread.created'`;
    const [basisRow] = yield* sql<{
      event_id: string;
      sequence: number;
    }>`SELECT event_id,sequence FROM orchestration_events WHERE stream_id=${childId} AND command_id=${delegated.commandId} ORDER BY sequence DESC LIMIT 1`;
    assert.equal(admissions[0]!.birth_sequence, birthRow!.sequence);
    assert.equal(admissions[0]!.birth_event_id, birthRow!.event_id);
    assert.equal(admissions[0]!.receipt_sequence, accepted.receipt.resultSequence);
    assert.equal(admissions[0]!.basis_sequence, basisRow!.sequence);
    assert.equal(admissions[0]!.basis_event_id, basisRow!.event_id);
    assert.equal(
      admissions[0]!.lease_id,
      `ordinary-lease:${digest({ commandId: delegated.commandId, subject: childId, checkout: "/delegated", birth: { eventId: birthRow!.event_id, sequence: birthRow!.sequence } })}`,
    );
    assert.equal(yield* Ref.get((yield* ObservationState).commits), 3);
    const after = yield* state;
    yield* Ref.set((yield* ObservationState).unavailable, true);
    assert.isFalse((yield* sink.commitCommand(input)).committed);
    assert.deepEqual(yield* state, after);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "foreign claim inserted inside acceptance invalidates preflight and rolls back before publish",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const observation = yield* ObservationState;
      yield* Ref.set(observation.published, 0);
      yield* sql`CREATE TRIGGER synthetic_foreign_race AFTER INSERT ON orchestration_command_receipts
      WHEN NEW.command_id='ordinary-message' BEGIN
      INSERT INTO native_creation_intents(claim_id,operation_id,preparation_id,command_id,thread_id,message_id,project_cwd,branch,worktree_path,canonical_preparation,intent_json)
      VALUES('foreign','foreign-op','foreign-prep','foreign-cmd','foreign-thread','foreign-message','/foreign-project','native','/ordinary','{}','{}'); END`;
      const before = yield* state;
      const failed = yield* orchestrator.dispatch(command).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.include(String(failed), "stale");
      assert.deepEqual(yield* state, before);
      assert.equal(yield* Ref.get(observation.published), 0);
      yield* sql`DROP TRIGGER synthetic_foreign_race`;
      yield* orchestrator.dispatch(command);
      assert.lengthOf((yield* state).admissions, 1);
      assert.isAbove(yield* Ref.get(observation.published), 0);
    }).pipe(Effect.provide(testLayer)),
);

const seedForeign = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO native_creation_intents(claim_id,operation_id,preparation_id,command_id,thread_id,message_id,project_cwd,branch,worktree_path,canonical_preparation,intent_json)
    VALUES('disjoint','disjoint-op','disjoint-prep','disjoint-cmd','disjoint-thread','disjoint-message','/foreign-project','native','/foreign-worktree','{}','{}')`;
});

it.effect("target capture and foreign physical inspection both happen outside SQL", () =>
  Effect.gen(function* () {
    const orchestrator = yield* seed;
    yield* seedForeign;
    yield* orchestrator.dispatch(command);
    const observation = yield* ObservationState;
    const physical = yield* Ref.get(observation.physical);
    assert.isTrue(physical.some((call) => call.kind === "directory"));
    assert.isTrue(physical.some((call) => call.kind === "git"));
    assert.isTrue(physical.some((call) => call.kind === "inspect"));
    assert.isTrue(physical.every((call) => !call.insideTransaction));
    assert.equal(yield* Ref.get(observation.preflights), 1);
    assert.equal(yield* Ref.get(observation.commits), 1);
    assert.lengthOf((yield* state).admissions, 1);
  }).pipe(Effect.provide(testLayer)),
);

// Full certificate/bridge receiving tests use a separate real local/common SQLite
// graph. The only substitutes are physical observations and preparation custody.
it.effect(
  "real original, target switch and release preserve original authority and publish after outer acknowledgement",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const g = yield* makeCommitFixture();
        const id = ThreadId.make("preparing-thread");
        const initial = {
          type: "thread.create" as const,
          commandId: CommandId.make("original-preparing"),
          threadId: id,
          projectId: ProjectId.make("preparing-project"),
          title: "Preparing",
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          initialMessage: {
            messageId: MessageId.make("preparing-message"),
            text: "Prepare exact target",
            attachments: [],
            workspaceStrategy: { type: "worktree" as const, branch: "work", baseRef: "main" },
          },
        };
        yield* g.sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES('preparing-project','Synthetic',${g.f.bPath},'[]',${now},${now})`;
        const localAcceptance = yield* g.reserve(initial.commandId);
        const accepted = yield* g.orchestrator.dispatch(initial, { localAcceptance });
        const origins = yield* g.checkout.readPreparationOrigins(initial.commandId);
        assert.lengthOf(origins, 1);
        assert.lengthOf(yield* g.sql`SELECT * FROM jones_ordinary_checkout_admissions`, 0);
        assert.lengthOf(yield* g.sql`SELECT * FROM jones_ordinary_checkout_owners`, 0);
        const origin = origins[0]!;
        const observationCount = g.observe().observations;
        const replayed = yield* g.orchestrator.dispatch(initial);
        assert.isTrue(replayed.replayed);
        assert.equal(replayed.sequence, accepted.sequence);
        assert.equal(g.observe().observations, observationCount);
        for (const legacyPreparationFailureKnown of [false, true]) {
          assert.isTrue(
            Exit.isFailure(
              yield* g.orchestrator
                .dispatch({ ...initial, legacyPreparationFailureKnown })
                .pipe(Effect.exit),
            ),
          );
        }
        assert.equal(g.observe().observations, observationCount);
        assert.lengthOf(yield* g.checkout.readPreparationOrigins(initial.commandId), 1);
        const switchCommand = {
          type: "thread.metadata.update" as const,
          commandId: CommandId.make("real-switch"),
          threadId: id,
          worktreePath: `${g.f.bPath}/work`,
          branch: "work",
        };
        const transitionAcceptance = yield* g.reserve(switchCommand.commandId);
        const reservation: Preparation.PreparationReservation = {
          operationId: switchCommand.commandId,
          generation: 0,
          acceptance: transitionAcceptance,
        };
        yield* g.preparation.withPreparation(
          { originRef: origin.originId, generation: 0, reservation },
          (handle) =>
            Effect.gen(function* () {
              const result: Preparation.MaterializedResult = {
                kind: "materialize",
                operationId: reservation.operationId,
                generation: 0,
                target: {
                  ...origin.initial,
                  worktreePath: switchCommand.worktreePath,
                  threadBranch: "work",
                },
                resolvedBaseRef: "synthetic-base-commit",
                requestedBaseRef: "main",
                resolvedBranch: "work",
                registeredPath: switchCommand.worktreePath,
                resultIdentity: "exact-synthetic-materialization",
              };
              // The filesystem owner does not know the final planner's updatedAt.
              const { threadRevision: _revision, ...target } = origin.initial;
              const materialized = {
                ...result,
                target: {
                  ...target,
                  worktreePath: switchCommand.worktreePath,
                  threadBranch: "work",
                },
              };
              g.retainResult(materialized);
              yield* g.preparation.withMaterializedResult(
                handle,
                { command: switchCommand, result: materialized },
                () =>
                  g.orchestrator.dispatch(switchCommand, {
                    preparation: handle,
                    localAcceptance: transitionAcceptance,
                  }),
              );
              const binding = yield* g.checkout.readPreparationBinding(origin.originId);
              assert.equal(binding?.revision, 1);
              assert.equal(binding?.target.cwd, switchCommand.worktreePath);
              const switchedCalls = g.observe().observations;
              yield* g.orchestrator.dispatch(switchCommand);
              assert.equal(g.observe().observations, switchedCalls);
              const release = {
                type: "prepared-run.release" as const,
                commandId: CommandId.make("real-release"),
                threadId: id,
                runId: RunId.make(origin.runId),
              };
              const releaseAcceptance = yield* g.reserve(release.commandId);
              yield* g.orchestrator.dispatch(release, {
                preparation: handle,
                localAcceptance: releaseAcceptance,
              });
              const admissions =
                yield* g.sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions`;
              assert.lengthOf(admissions, 1);
              assert.equal(admissions[0]?.command_id, initial.commandId);
              assert.equal(admissions[0]?.receipt_sequence, accepted.sequence);
              assert.equal(admissions[0]?.checkout_key, switchCommand.worktreePath);
              const released = yield* g.checkout.readPreparationRelease(origin.originId);
              assert.equal(released?.commandId, release.commandId);
              const links =
                yield* g.sql`SELECT * FROM jones_ordinary_checkout_effect_links WHERE effect_id=${released!.effectId}`;
              assert.lengthOf(links, 1);
              const effects = yield* g.sql<{
                command_id: string;
              }>`SELECT command_id FROM orchestration_v2_effect_outbox WHERE effect_id=${released!.effectId}`;
              assert.equal(effects[0]?.command_id, release.commandId);
              const releasedCalls = g.observe().observations;
              yield* g.orchestrator.dispatch(release);
              assert.equal(g.observe().observations, releasedCalls);
            }),
        );
        assert.isAbove(g.observe().publications, 0);
      }),
    ),
);

it.effect.each(["origin", "binding", "release"] as const)(
  "actual %s failure rolls back receipt, events, projection, outbox, bridge and Jones certificate together",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const g = yield* makeCommitFixture();
        const id = ThreadId.make("rollback-preparing");
        const original = {
          type: "thread.create" as const,
          commandId: CommandId.make("rollback-original"),
          threadId: id,
          projectId: ProjectId.make("preparing-project"),
          title: "Preparing",
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          initialMessage: {
            messageId: MessageId.make("rollback-message"),
            text: "Prepare root",
            attachments: [],
            workspaceStrategy: { type: "root" as const },
          },
        };
        yield* g.sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
        VALUES('preparing-project','Synthetic',${g.f.bPath},'[]',${now},${now})`;
        const snapshot = Effect.gen(function* () {
          const tables = [
            "orchestration_command_receipts",
            "orchestration_events",
            "orchestration_v2_projection_threads",
            "orchestration_v2_projection_runs",
            "orchestration_v2_effect_outbox",
            "jones_common_admission_bridge",
            "jones_ordinary_checkout_preparing_origins",
            "jones_ordinary_checkout_preparing_bindings",
            "jones_ordinary_checkout_preparing_releases",
            "jones_ordinary_checkout_admissions",
            "jones_ordinary_checkout_effect_links",
          ];
          return yield* Effect.forEach(tables, (table) =>
            g.sql.unsafe(`SELECT * FROM ${table} ORDER BY rowid`),
          );
        });
        const table =
          failure === "origin"
            ? "jones_ordinary_checkout_preparing_origins"
            : failure === "binding"
              ? "jones_ordinary_checkout_preparing_bindings"
              : "jones_ordinary_checkout_effect_links";
        const attempt = <A, E, R>(write: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            yield* g.sql.unsafe(
              `CREATE TRIGGER injected_certificate_failure AFTER INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'certificate failure'); END`,
            );
            const before = yield* snapshot;
            const published = g.observe().publications;
            assert.isTrue(Exit.isFailure(yield* write.pipe(Effect.exit)));
            assert.deepEqual(yield* snapshot, before);
            assert.equal(g.observe().publications, published);
            yield* g.sql`DROP TRIGGER injected_certificate_failure`;
          });
        const acceptance = yield* g.reserve(original.commandId);
        if (failure === "origin") {
          yield* attempt(g.orchestrator.dispatch(original, { localAcceptance: acceptance }));
          return;
        }
        yield* g.orchestrator.dispatch(original, { localAcceptance: acceptance });
        const origin = (yield* g.checkout.readPreparationOrigins(original.commandId))[0]!;
        const command = {
          type: "thread.metadata.update" as const,
          threadId: id,
          commandId: CommandId.make("rollback-binding"),
          worktreePath: null,
          branch: null,
        };
        const localAcceptance = yield* g.reserve(command.commandId);
        const reservation = {
          operationId: command.commandId,
          generation: 0,
          acceptance: localAcceptance,
        };
        yield* g.preparation.withPreparation(
          { originRef: origin.originId, generation: 0, reservation },
          (handle) =>
            Effect.gen(function* () {
              const { threadRevision: _revision, ...target } = origin.initial;
              const result: Preparation.MaterializedResult = {
                kind: "materialize",
                operationId: command.commandId,
                generation: 0,
                target,
                resolvedBaseRef: null,
                requestedBaseRef: null,
                resolvedBranch: null,
                registeredPath: g.f.bPath,
                resultIdentity: "root-materialized",
              };
              g.retainResult(result);
              const switchWrite = g.preparation.withMaterializedResult(
                handle,
                { command, result },
                () => g.orchestrator.dispatch(command, { preparation: handle, localAcceptance }),
              );
              if (failure === "binding") {
                yield* attempt(switchWrite);
                return;
              }
              yield* switchWrite;
              const release = {
                type: "prepared-run.release" as const,
                commandId: CommandId.make("rollback-release"),
                threadId: id,
                runId: RunId.make(origin.runId),
              };
              const releaseAcceptance = yield* g.reserve(release.commandId);
              yield* attempt(
                g.orchestrator.dispatch(release, {
                  preparation: handle,
                  localAcceptance: releaseAcceptance,
                }),
              );
            }),
        );
      }),
    ),
);

it.effect(
  "lost shared acknowledgement preserves local certificate, suppresses publication, and exact replay never reacquires",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const g = yield* makeCommitFixture({ lostSharedAck: true });
        const id = ThreadId.make("unknown-ack-thread");
        yield* g.sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES('unknown-project','Synthetic',${g.f.bPath},'[]',${now},${now})`;
        const original = {
          type: "thread.create" as const,
          commandId: CommandId.make("unknown-original"),
          threadId: id,
          projectId: ProjectId.make("unknown-project"),
          title: "Unknown ack",
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          initialMessage: {
            messageId: MessageId.make("unknown-message"),
            text: "Prepare root",
            attachments: [],
            workspaceStrategy: { type: "root" as const },
          },
        };
        const localAcceptance = yield* g.reserve(original.commandId);
        const published = g.observe().publications;
        assert.isTrue(
          Exit.isFailure(
            yield* g.orchestrator.dispatch(original, { localAcceptance }).pipe(Effect.exit),
          ),
        );
        assert.lengthOf(yield* g.checkout.readPreparationOrigins(original.commandId), 1);
        assert.lengthOf(yield* g.sql`SELECT * FROM jones_common_admission_bridge`, 1);
        assert.equal(g.observe().publications, published);
        const observations = g.observe().observations;
        assert.isTrue((yield* g.orchestrator.dispatch(original)).replayed);
        assert.equal(g.observe().observations, observations);
        assert.equal(g.observe().publications, published);
        assert.lengthOf(yield* g.checkout.readPreparationOrigins(original.commandId), 1);
        assert.lengthOf(yield* g.sql`SELECT * FROM jones_common_admission_bridge`, 1);
      }),
    ),
);
