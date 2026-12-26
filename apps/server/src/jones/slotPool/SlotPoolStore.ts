import {
  EnvironmentId,
  IsoDateTime,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  SLOT_POOL_RECENT_EVENTS_LIMIT,
  SlotPoolEventKind,
  type SlotPoolEventRecord,
  SlotPoolId,
  SlotPoolSlotState,
  SlotPoolState,
  SlotPoolTemplate,
  slotPoolClientRequestId,
} from "@t3tools/contracts/jones/slotPool";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const MAX_RETAINED_EVENTS_PER_POOL = 200;

export const StoredSlotPoolResolvedLocal = Schema.Struct({
  kind: Schema.Literal("local"),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  projectId: ProjectId,
  commandProjectId: Schema.optional(ProjectId),
  workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
});
export type StoredSlotPoolResolvedLocal = typeof StoredSlotPoolResolvedLocal.Type;

export const StoredSlotPoolResolvedRemote = Schema.Struct({
  kind: Schema.Literal("remote"),
  environmentId: EnvironmentId,
});
export type StoredSlotPoolResolvedRemote = typeof StoredSlotPoolResolvedRemote.Type;

export const StoredSlotPoolTemplate = Schema.Struct({
  template: SlotPoolTemplate,
  resolved: Schema.optional(
    Schema.Union([StoredSlotPoolResolvedLocal, StoredSlotPoolResolvedRemote]),
  ),
});
export type StoredSlotPoolTemplate = typeof StoredSlotPoolTemplate.Type;

const StoredSlotPoolTemplateJson = Schema.fromJsonString(StoredSlotPoolTemplate);

export class SlotPoolStorageError extends Schema.TaggedError<SlotPoolStorageError>()(
  "SlotPoolStorageError",
  {
    operation: Schema.String,
    poolId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.poolId === undefined
      ? `Slot pool storage operation '${this.operation}' failed.`
      : `Slot pool storage operation '${this.operation}' failed for pool '${this.poolId}'.`;
  }
}

export class SlotPoolAlreadyExistsError extends Schema.TaggedError<SlotPoolAlreadyExistsError>()(
  "SlotPoolAlreadyExistsError",
  {
    poolId: Schema.String,
  },
) {
  override get message(): string {
    return `Slot pool '${this.poolId}' already exists.`;
  }
}

const isSlotPoolAlreadyExistsError = Schema.is(SlotPoolAlreadyExistsError);

export interface SlotPoolRecord {
  readonly poolId: SlotPoolId;
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly parentProviderInstanceId: ProviderInstanceId;
  readonly parentProviderSessionId: string;
  readonly parentEnvironmentId: EnvironmentId;
  readonly createClientRequestId: string | null;
  readonly state: SlotPoolState;
  readonly targetN: number;
  readonly ceilingC: number;
  readonly maxUnknown: number;
  readonly circuitBreakerThreshold: number;
  readonly consecutiveFailures: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly breakerReason: string | null;
  readonly breakerTripCount: number;
  readonly storedTemplate: StoredSlotPoolTemplate;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
}

export interface SlotPoolSlotRecord {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly state: SlotPoolSlotState;
  readonly generation: number;
  readonly clientRequestId: string | null;
  readonly taskId: NodeId | null;
  readonly childThreadId: ThreadId | null;
  readonly childRunId: RunId | null;
  readonly lastError: string | null;
  readonly lastEvidenceAt: IsoDateTime | null;
  readonly updatedAt: IsoDateTime;
}

export interface SlotPoolSnapshot {
  readonly pool: SlotPoolRecord;
  readonly slots: ReadonlyArray<SlotPoolSlotRecord>;
  readonly recentEvents: ReadonlyArray<SlotPoolEventRecord>;
}

export interface CreateSlotPoolRowInput {
  readonly poolId: SlotPoolId;
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly parentProviderInstanceId: ProviderInstanceId;
  readonly parentProviderSessionId: string;
  readonly parentEnvironmentId: EnvironmentId;
  readonly createClientRequestId: string | null;
  readonly targetN: number;
  readonly ceilingC: number;
  readonly maxUnknown: number;
  readonly circuitBreakerThreshold: number;
  readonly storedTemplate: StoredSlotPoolTemplate;
  readonly now: IsoDateTime;
}

export interface SlotTransitionMutation {
  readonly poolId: SlotPoolId;
  readonly slotIndex: number;
  readonly expectedGeneration: number;
  readonly nextSlotState: SlotPoolSlotState;
  readonly taskId?: NodeId | null | undefined;
  readonly childThreadId?: ThreadId | null | undefined;
  readonly childRunId?: RunId | null | undefined;
  readonly lastError?: string | null | undefined;
  readonly lastEvidenceAt?: IsoDateTime | null | undefined;
  readonly poolPatch?:
    | {
        readonly state?: SlotPoolState | undefined;
        readonly consecutiveFailures?: number | undefined;
        readonly completedCount?: number | undefined;
        readonly failedCount?: number | undefined;
        readonly breakerReason?: string | null | undefined;
        readonly breakerTripCount?: number | undefined;
      }
    | undefined;
  readonly events?: ReadonlyArray<SlotPoolEventRecord> | undefined;
  readonly now: IsoDateTime;
}

export interface PoolUpdateMutation {
  readonly poolId: SlotPoolId;
  readonly state?: SlotPoolState | undefined;
  readonly targetN?: number | undefined;
  readonly ceilingC?: number | undefined;
  readonly maxUnknown?: number | undefined;
  readonly circuitBreakerThreshold?: number | undefined;
  readonly consecutiveFailures?: number | undefined;
  readonly breakerReason?: string | null | undefined;
  readonly breakerTripCount?: number | undefined;
  /** Frees this slot if the leaf of this generation is still quarantined in it. */
  readonly releaseQuarantined?:
    | { readonly slotIndex: number; readonly generation: number }
    | undefined;
  readonly events?: ReadonlyArray<SlotPoolEventRecord> | undefined;
  readonly now: IsoDateTime;
}

export class SlotPoolStore extends Context.Service<
  SlotPoolStore,
  {
    readonly createPool: (
      input: CreateSlotPoolRowInput,
    ) => Effect.Effect<
      { readonly created: boolean; readonly snapshot: SlotPoolSnapshot },
      SlotPoolStorageError | SlotPoolAlreadyExistsError
    >;
    readonly getPool: (
      poolId: SlotPoolId,
    ) => Effect.Effect<SlotPoolSnapshot | null, SlotPoolStorageError>;
    readonly listNonDrainedPools: () => Effect.Effect<
      ReadonlyArray<SlotPoolSnapshot>,
      SlotPoolStorageError
    >;
    readonly listPoolsByParentThread: (
      parentThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<SlotPoolSnapshot>, SlotPoolStorageError>;
    readonly findSlotByTaskId: (
      taskId: NodeId,
    ) => Effect.Effect<
      { readonly pool: SlotPoolRecord; readonly slot: SlotPoolSlotRecord } | null,
      SlotPoolStorageError
    >;
    readonly findSlotByChildThreadId: (
      childThreadId: ThreadId,
    ) => Effect.Effect<
      { readonly pool: SlotPoolRecord; readonly slot: SlotPoolSlotRecord } | null,
      SlotPoolStorageError
    >;
    readonly claimEmptySlot: (input: {
      readonly poolId: SlotPoolId;
      readonly slotIndex: number;
      readonly now: IsoDateTime;
    }) => Effect.Effect<SlotPoolSlotRecord | null, SlotPoolStorageError>;
    readonly applySlotTransition: (
      mutation: SlotTransitionMutation,
    ) => Effect.Effect<boolean, SlotPoolStorageError>;
    readonly updatePool: (
      mutation: PoolUpdateMutation,
    ) => Effect.Effect<SlotPoolSnapshot | null, SlotPoolStorageError>;
  }
>()("t3/jones/slotPool/SlotPoolStore") {}

interface RawPoolRow {
  readonly pool_id: string;
  readonly parent_thread_id: string;
  readonly parent_run_id: string;
  readonly parent_node_id: string;
  readonly parent_provider_instance_id: string;
  readonly parent_provider_session_id: string;
  readonly parent_environment_id: string;
  readonly create_client_request_id: string | null;
  readonly state: string;
  readonly target_n: number;
  readonly ceiling_c: number;
  readonly max_unknown: number;
  readonly circuit_breaker_threshold: number;
  readonly consecutive_failures: number;
  readonly completed_count: number;
  readonly failed_count: number;
  readonly breaker_reason: string | null;
  readonly breaker_trip_count: number;
  readonly template_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawSlotRow {
  readonly pool_id: string;
  readonly slot_index: number;
  readonly state: string;
  readonly generation: number;
  readonly client_request_id: string | null;
  readonly task_id: string | null;
  readonly child_thread_id: string | null;
  readonly child_run_id: string | null;
  readonly last_error: string | null;
  readonly last_evidence_at: string | null;
  readonly updated_at: string;
}

interface RawEventRow {
  readonly slot_index: number;
  readonly generation: number;
  readonly kind: string;
  readonly task_id: string | null;
  readonly child_thread_id: string | null;
  readonly error: string | null;
  readonly occurred_at: string;
}

const decodeStoredTemplate = Schema.decodeUnknownEffect(StoredSlotPoolTemplateJson);
const encodeStoredTemplate = Schema.encodeSync(StoredSlotPoolTemplateJson);
const decodePoolState = Schema.decodeUnknownSync(SlotPoolState);
const decodeSlotState = Schema.decodeUnknownSync(SlotPoolSlotState);
const decodeEventKind = Schema.decodeUnknownSync(SlotPoolEventKind);

const decodePoolRow = Effect.fnUntraced(function* (row: RawPoolRow) {
  const storedTemplate = yield* decodeStoredTemplate(row.template_json);
  return {
    poolId: row.pool_id as SlotPoolId,
    parentThreadId: ThreadId.make(row.parent_thread_id),
    parentRunId: RunId.make(row.parent_run_id),
    parentNodeId: NodeId.make(row.parent_node_id),
    parentProviderInstanceId: ProviderInstanceId.make(row.parent_provider_instance_id),
    parentProviderSessionId: row.parent_provider_session_id,
    parentEnvironmentId: EnvironmentId.make(row.parent_environment_id),
    createClientRequestId: row.create_client_request_id,
    state: decodePoolState(row.state),
    targetN: row.target_n,
    ceilingC: row.ceiling_c,
    maxUnknown: row.max_unknown,
    circuitBreakerThreshold: row.circuit_breaker_threshold,
    consecutiveFailures: row.consecutive_failures,
    completedCount: row.completed_count,
    failedCount: row.failed_count,
    breakerReason: row.breaker_reason,
    breakerTripCount: row.breaker_trip_count,
    storedTemplate,
    createdAt: row.created_at as IsoDateTime,
    updatedAt: row.updated_at as IsoDateTime,
  } satisfies SlotPoolRecord;
});

const decodeSlotRow = (row: RawSlotRow): SlotPoolSlotRecord => ({
  poolId: row.pool_id as SlotPoolId,
  slotIndex: row.slot_index,
  state: decodeSlotState(row.state),
  generation: row.generation,
  clientRequestId: row.client_request_id,
  taskId: row.task_id === null ? null : NodeId.make(row.task_id),
  childThreadId: row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id),
  childRunId: row.child_run_id === null ? null : RunId.make(row.child_run_id),
  lastError: row.last_error,
  lastEvidenceAt: row.last_evidence_at as IsoDateTime | null,
  updatedAt: row.updated_at as IsoDateTime,
});

const decodeEventRow = (row: RawEventRow): SlotPoolEventRecord => ({
  slotIndex: row.slot_index,
  generation: row.generation,
  kind: decodeEventKind(row.kind),
  taskId: row.task_id === null ? null : NodeId.make(row.task_id),
  childThreadId: row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id),
  error: row.error,
  occurredAt: row.occurred_at as IsoDateTime,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = makeJonesTablePresence(sql);

  const readSnapshot = Effect.fnUntraced(function* (pool: SlotPoolRecord) {
    const [slotRows, eventRows] = yield* Effect.all([
      sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation, client_request_id,
        task_id, child_thread_id, child_run_id, last_error, last_evidence_at, updated_at
        FROM jones_slot_pool_slots
        WHERE pool_id = ${pool.poolId}
        ORDER BY slot_index ASC`,
      sql<RawEventRow>`SELECT slot_index, generation, kind, task_id, child_thread_id,
        error, occurred_at
        FROM jones_slot_pool_events
        WHERE pool_id = ${pool.poolId}
        ORDER BY event_id DESC
        LIMIT ${SLOT_POOL_RECENT_EVENTS_LIMIT}`,
    ]);
    return {
      pool,
      slots: slotRows.map(decodeSlotRow),
      recentEvents: eventRows.map(decodeEventRow),
    } satisfies SlotPoolSnapshot;
  });

  const appendEventsInTx = Effect.fnUntraced(function* (
    poolId: SlotPoolId,
    events: ReadonlyArray<SlotPoolEventRecord> | undefined,
  ) {
    if (events === undefined || events.length === 0) return;
    for (const event of events) {
      yield* sql`INSERT INTO jones_slot_pool_events
        (pool_id, slot_index, generation, kind, task_id, child_thread_id, error, occurred_at)
        VALUES (${poolId}, ${event.slotIndex}, ${event.generation}, ${event.kind},
          ${event.taskId}, ${event.childThreadId}, ${event.error}, ${event.occurredAt})`;
    }
    yield* sql`DELETE FROM jones_slot_pool_events
      WHERE pool_id = ${poolId}
      AND event_id NOT IN (
        SELECT event_id FROM jones_slot_pool_events
        WHERE pool_id = ${poolId}
        ORDER BY event_id DESC
        LIMIT ${MAX_RETAINED_EVENTS_PER_POOL}
      )`;
  });

  const createPool: SlotPoolStore["Service"]["createPool"] = Effect.fn("SlotPoolStore.createPool")(
    function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (input.createClientRequestId !== null) {
              const existingByKey = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
                WHERE parent_thread_id = ${input.parentThreadId}
                  AND create_client_request_id = ${input.createClientRequestId}
                LIMIT 1`;
              if (existingByKey[0] !== undefined) {
                const decoded = yield* decodePoolRow(existingByKey[0]);
                return {
                  created: false,
                  snapshot: yield* readSnapshot(decoded),
                };
              }
            }
            const existingById = yield* sql<{ pool_id: string }>`SELECT pool_id
              FROM jones_slot_pools WHERE pool_id = ${input.poolId} LIMIT 1`;
            if (existingById[0] !== undefined) {
              return yield* new SlotPoolAlreadyExistsError({ poolId: input.poolId });
            }
            const templateJson = encodeStoredTemplate(input.storedTemplate);
            yield* sql`INSERT INTO jones_slot_pools (
              pool_id, parent_thread_id, parent_run_id, parent_node_id,
              parent_provider_instance_id, parent_provider_session_id, parent_environment_id,
              create_client_request_id, state, target_n, ceiling_c, max_unknown,
              circuit_breaker_threshold, consecutive_failures, completed_count, failed_count,
              breaker_reason, breaker_trip_count, template_json, created_at, updated_at
            ) VALUES (
              ${input.poolId}, ${input.parentThreadId}, ${input.parentRunId}, ${input.parentNodeId},
              ${input.parentProviderInstanceId}, ${input.parentProviderSessionId},
              ${input.parentEnvironmentId}, ${input.createClientRequestId}, 'active',
              ${input.targetN}, ${input.ceilingC}, ${input.maxUnknown},
              ${input.circuitBreakerThreshold}, 0, 0, 0, NULL, 0, ${templateJson},
              ${input.now}, ${input.now}
            )`;
            for (let slotIndex = 0; slotIndex < input.ceilingC; slotIndex += 1) {
              yield* sql`INSERT INTO jones_slot_pool_slots (
                pool_id, slot_index, state, generation, client_request_id,
                task_id, child_thread_id, child_run_id, last_error, last_evidence_at, updated_at
              ) VALUES (
                ${input.poolId}, ${slotIndex}, 'EMPTY', 0, NULL,
                NULL, NULL, NULL, NULL, NULL, ${input.now}
              )`;
            }
            const inserted = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
              WHERE pool_id = ${input.poolId} LIMIT 1`;
            const decoded = yield* decodePoolRow(inserted[0]!);
            return {
              created: true,
              snapshot: yield* readSnapshot(decoded),
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isSlotPoolAlreadyExistsError(cause)
              ? cause
              : new SlotPoolStorageError({
                  operation: "createPool",
                  poolId: input.poolId,
                  cause,
                }),
          ),
        );
    },
  );

  const getPool: SlotPoolStore["Service"]["getPool"] = Effect.fn("SlotPoolStore.getPool")(
    function* (poolId) {
      if (!(yield* present("jones_slot_pools"))) return null;
      const rows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
        WHERE pool_id = ${poolId} LIMIT 1`;
      if (rows[0] === undefined) return null;
      const decoded = yield* decodePoolRow(rows[0]);
      return yield* readSnapshot(decoded);
    },
    (effect, poolId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new SlotPoolStorageError({ operation: "getPool", poolId, cause }),
        ),
      ),
  );

  const listNonDrainedPools: SlotPoolStore["Service"]["listNonDrainedPools"] = Effect.fn(
    "SlotPoolStore.listNonDrainedPools",
  )(
    function* () {
      if (!(yield* present("jones_slot_pools"))) return [];
      const rows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
        WHERE state != 'drained'
        ORDER BY created_at ASC`;
      return yield* Effect.forEach(rows, (row) =>
        decodePoolRow(row).pipe(Effect.flatMap(readSnapshot)),
      );
    },
    Effect.mapError(
      (cause) => new SlotPoolStorageError({ operation: "listNonDrainedPools", cause }),
    ),
  );

  const listPoolsByParentThread: SlotPoolStore["Service"]["listPoolsByParentThread"] = Effect.fn(
    "SlotPoolStore.listPoolsByParentThread",
  )(
    function* (parentThreadId) {
      if (!(yield* present("jones_slot_pools"))) return [];
      const rows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
        WHERE parent_thread_id = ${parentThreadId}
        ORDER BY created_at ASC`;
      return yield* Effect.forEach(rows, (row) =>
        decodePoolRow(row).pipe(Effect.flatMap(readSnapshot)),
      );
    },
    Effect.mapError(
      (cause) => new SlotPoolStorageError({ operation: "listPoolsByParentThread", cause }),
    ),
  );

  const findSlotByTaskId: SlotPoolStore["Service"]["findSlotByTaskId"] = Effect.fn(
    "SlotPoolStore.findSlotByTaskId",
  )(
    function* (taskId) {
      if (!(yield* present("jones_slot_pool_slots"))) return null;
      const slotRows = yield* sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation,
        client_request_id, task_id, child_thread_id, child_run_id, last_error,
        last_evidence_at, updated_at
        FROM jones_slot_pool_slots
        WHERE task_id = ${taskId}
        LIMIT 1`;
      if (slotRows[0] === undefined) return null;
      const slot = decodeSlotRow(slotRows[0]);
      const poolRows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
        WHERE pool_id = ${slot.poolId} LIMIT 1`;
      if (poolRows[0] === undefined) return null;
      const pool = yield* decodePoolRow(poolRows[0]);
      return { pool, slot };
    },
    Effect.mapError((cause) => new SlotPoolStorageError({ operation: "findSlotByTaskId", cause })),
  );

  const findSlotByChildThreadId: SlotPoolStore["Service"]["findSlotByChildThreadId"] = Effect.fn(
    "SlotPoolStore.findSlotByChildThreadId",
  )(
    function* (childThreadId) {
      if (!(yield* present("jones_slot_pool_slots"))) return null;
      const slotRows = yield* sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation,
        client_request_id, task_id, child_thread_id, child_run_id, last_error,
        last_evidence_at, updated_at
        FROM jones_slot_pool_slots
        WHERE child_thread_id = ${childThreadId}
        LIMIT 1`;
      if (slotRows[0] === undefined) return null;
      const slot = decodeSlotRow(slotRows[0]);
      const poolRows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
        WHERE pool_id = ${slot.poolId} LIMIT 1`;
      if (poolRows[0] === undefined) return null;
      const pool = yield* decodePoolRow(poolRows[0]);
      return { pool, slot };
    },
    Effect.mapError(
      (cause) => new SlotPoolStorageError({ operation: "findSlotByChildThreadId", cause }),
    ),
  );

  const claimEmptySlot: SlotPoolStore["Service"]["claimEmptySlot"] = Effect.fn(
    "SlotPoolStore.claimEmptySlot",
  )(
    function* ({ poolId, slotIndex, now }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation,
            client_request_id, task_id, child_thread_id, child_run_id, last_error,
            last_evidence_at, updated_at
            FROM jones_slot_pool_slots
            WHERE pool_id = ${poolId} AND slot_index = ${slotIndex}
            LIMIT 1`;
          const existing = rows[0];
          if (existing === undefined || existing.state !== "EMPTY") return null;
          const nextGeneration = existing.generation + 1;
          const clientRequestId = slotPoolClientRequestId(poolId, slotIndex, nextGeneration);
          yield* sql`UPDATE jones_slot_pool_slots
            SET state = 'LAUNCHING',
                generation = ${nextGeneration},
                client_request_id = ${clientRequestId},
                task_id = NULL,
                child_thread_id = NULL,
                child_run_id = NULL,
                last_error = NULL,
                last_evidence_at = NULL,
                updated_at = ${now}
            WHERE pool_id = ${poolId}
              AND slot_index = ${slotIndex}
              AND state = 'EMPTY'
              AND generation = ${existing.generation}`;
          yield* sql`UPDATE jones_slot_pools SET updated_at = ${now} WHERE pool_id = ${poolId}`;
          const updated = yield* sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation,
            client_request_id, task_id, child_thread_id, child_run_id, last_error,
            last_evidence_at, updated_at
            FROM jones_slot_pool_slots
            WHERE pool_id = ${poolId} AND slot_index = ${slotIndex}
            LIMIT 1`;
          return updated[0] === undefined ? null : decodeSlotRow(updated[0]);
        }),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlotPoolStorageError({ operation: "claimEmptySlot", poolId: input.poolId, cause }),
        ),
      ),
  );

  const applySlotTransition: SlotPoolStore["Service"]["applySlotTransition"] = Effect.fn(
    "SlotPoolStore.applySlotTransition",
  )(
    function* (mutation) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawSlotRow>`SELECT pool_id, slot_index, state, generation,
            client_request_id, task_id, child_thread_id, child_run_id, last_error,
            last_evidence_at, updated_at
            FROM jones_slot_pool_slots
            WHERE pool_id = ${mutation.poolId} AND slot_index = ${mutation.slotIndex}
            LIMIT 1`;
          const current = rows[0];
          if (current === undefined || current.generation !== mutation.expectedGeneration) {
            return false;
          }
          const nextTaskId = mutation.taskId === undefined ? current.task_id : mutation.taskId;
          const nextChildThreadId =
            mutation.childThreadId === undefined ? current.child_thread_id : mutation.childThreadId;
          const nextChildRunId =
            mutation.childRunId === undefined ? current.child_run_id : mutation.childRunId;
          const nextLastError =
            mutation.lastError === undefined ? current.last_error : mutation.lastError;
          const nextLastEvidenceAt =
            mutation.lastEvidenceAt === undefined
              ? current.last_evidence_at
              : mutation.lastEvidenceAt;

          yield* sql`UPDATE jones_slot_pool_slots
            SET state = ${mutation.nextSlotState},
                task_id = ${nextTaskId},
                child_thread_id = ${nextChildThreadId},
                child_run_id = ${nextChildRunId},
                last_error = ${nextLastError},
                last_evidence_at = ${nextLastEvidenceAt},
                updated_at = ${mutation.now}
            WHERE pool_id = ${mutation.poolId}
              AND slot_index = ${mutation.slotIndex}
              AND generation = ${mutation.expectedGeneration}`;

          if (mutation.poolPatch !== undefined) {
            const poolRows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
              WHERE pool_id = ${mutation.poolId} LIMIT 1`;
            const currentPool = poolRows[0];
            if (currentPool !== undefined) {
              yield* sql`UPDATE jones_slot_pools
                SET state = ${mutation.poolPatch.state ?? currentPool.state},
                    consecutive_failures = ${mutation.poolPatch.consecutiveFailures ?? currentPool.consecutive_failures},
                    completed_count = ${mutation.poolPatch.completedCount ?? currentPool.completed_count},
                    failed_count = ${mutation.poolPatch.failedCount ?? currentPool.failed_count},
                    breaker_reason = ${mutation.poolPatch.breakerReason === undefined ? currentPool.breaker_reason : mutation.poolPatch.breakerReason},
                    breaker_trip_count = ${mutation.poolPatch.breakerTripCount ?? currentPool.breaker_trip_count},
                    updated_at = ${mutation.now}
                WHERE pool_id = ${mutation.poolId}`;
            }
          } else {
            yield* sql`UPDATE jones_slot_pools
              SET updated_at = ${mutation.now}
              WHERE pool_id = ${mutation.poolId}`;
          }

          yield* appendEventsInTx(mutation.poolId, mutation.events);
          return true;
        }),
      );
    },
    (effect, mutation) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlotPoolStorageError({
              operation: "applySlotTransition",
              poolId: mutation.poolId,
              cause,
            }),
        ),
      ),
  );

  const updatePool: SlotPoolStore["Service"]["updatePool"] = Effect.fn("SlotPoolStore.updatePool")(
    function* (mutation) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const poolRows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
            WHERE pool_id = ${mutation.poolId} LIMIT 1`;
          const current = poolRows[0];
          if (current === undefined) return null;
          const nextCeilingC = mutation.ceilingC ?? current.ceiling_c;
          yield* sql`UPDATE jones_slot_pools
            SET state = ${mutation.state ?? current.state},
                target_n = ${mutation.targetN ?? current.target_n},
                ceiling_c = ${nextCeilingC},
                max_unknown = ${mutation.maxUnknown ?? current.max_unknown},
                circuit_breaker_threshold = ${mutation.circuitBreakerThreshold ?? current.circuit_breaker_threshold},
                consecutive_failures = ${mutation.consecutiveFailures ?? current.consecutive_failures},
                breaker_reason = ${mutation.breakerReason === undefined ? current.breaker_reason : mutation.breakerReason},
                breaker_trip_count = ${mutation.breakerTripCount ?? current.breaker_trip_count},
                updated_at = ${mutation.now}
            WHERE pool_id = ${mutation.poolId}`;

          if (nextCeilingC > current.ceiling_c) {
            const existingMaxRows = yield* sql<{ max_idx: number | null }>`
              SELECT MAX(slot_index) AS max_idx FROM jones_slot_pool_slots
              WHERE pool_id = ${mutation.poolId}`;
            const startIndex = (existingMaxRows[0]?.max_idx ?? -1) + 1;
            for (let slotIndex = startIndex; slotIndex < nextCeilingC; slotIndex += 1) {
              yield* sql`INSERT OR IGNORE INTO jones_slot_pool_slots (
                pool_id, slot_index, state, generation, client_request_id,
                task_id, child_thread_id, child_run_id, last_error, last_evidence_at, updated_at
              ) VALUES (
                ${mutation.poolId}, ${slotIndex}, 'EMPTY', 0, NULL,
                NULL, NULL, NULL, NULL, NULL, ${mutation.now}
              )`;
            }
          }

          if (mutation.releaseQuarantined !== undefined) {
            const { slotIndex, generation } = mutation.releaseQuarantined;
            yield* sql`UPDATE jones_slot_pool_slots
              SET state = 'EMPTY',
                  task_id = NULL,
                  child_thread_id = NULL,
                  child_run_id = NULL,
                  last_error = NULL,
                  updated_at = ${mutation.now}
              WHERE pool_id = ${mutation.poolId} AND state = 'QUARANTINED'
                AND slot_index = ${slotIndex} AND generation = ${generation}`;
          }

          yield* appendEventsInTx(mutation.poolId, mutation.events);

          const updatedRows = yield* sql<RawPoolRow>`SELECT * FROM jones_slot_pools
            WHERE pool_id = ${mutation.poolId} LIMIT 1`;
          const decoded = yield* decodePoolRow(updatedRows[0]!);
          return yield* readSnapshot(decoded);
        }),
      );
    },
    (effect, mutation) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlotPoolStorageError({ operation: "updatePool", poolId: mutation.poolId, cause }),
        ),
      ),
  );

  return SlotPoolStore.of({
    createPool,
    getPool,
    listNonDrainedPools,
    listPoolsByParentThread,
    findSlotByTaskId,
    findSlotByChildThreadId,
    claimEmptySlot,
    applySlotTransition,
    updatePool,
  });
});

export const layer = Layer.effect(SlotPoolStore, make);
