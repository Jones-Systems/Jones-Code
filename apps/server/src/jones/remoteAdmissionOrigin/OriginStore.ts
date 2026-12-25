import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClientLaunchSuccess } from "@t3tools/contracts/jones/clientLaunch";
import { RemoteAdmissionLaunchResult } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { noEffectFailures } from "../threadResultDependencies/AdmissionObservation.ts";
import type { OriginWakeCommit } from "../threadResultDependencies/DependencyCommit.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

export interface ReturnBinding {
  readonly rootObservationKey: string;
  readonly originThreadId: string;
  readonly returnRouteKey: string;
  readonly waiterGeneration: number;
  readonly waiterRunId: string | null;
}
const AdmissionObservation = OrchestratorMcpFailure.fields.remoteAdmission.schema;
type AdmissionObservation = typeof AdmissionObservation.Type;
const DefiniteRefusalCode = Schema.Literals([
  "invalid_request",
  "capability_denied",
  "remote_admission_denied",
]);
export const isDefiniteLaunchRefusal = Schema.is(DefiniteRefusalCode);

export function launchRefusalCode(error: OrchestratorMcpFailure) {
  if (isDefiniteLaunchRefusal(error.code)) return error.code;
  // Keep saved inline replies readable by builds that only know the original codes.
  if (error.remoteAdmission === undefined && noEffectFailures.has(error.code))
    return "invalid_request";
  return undefined;
}
const InlineReply = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("success"),
    result: ClientLaunchSuccess,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("refusal"),
    code: DefiniteRefusalCode,
    message: Schema.String,
    remoteAdmission: Schema.optionalKey(AdmissionObservation),
  }),
]);
export type InlineReply = typeof InlineReply.Type;
const ReturnBindingRecord = Schema.Struct({
  rootObservationKey: Schema.String,
  originThreadId: Schema.String,
  returnRouteKey: Schema.String,
  waiterGeneration: Schema.Number,
  waiterRunId: Schema.NullOr(Schema.String),
});
const OriginIntentRecord = Schema.Struct({
  phase: Schema.Literals(["prepared", "held", "sent_unknown"]),
  fingerprint: Schema.String,
  registered: Schema.Boolean,
  acknowledged: Schema.Boolean,
  legacyWire: Schema.optionalKey(Schema.Boolean),
  notifyOnCompletion: Schema.optionalKey(Schema.Boolean),
  inlineReply: Schema.optionalKey(InlineReply),
  lastObserved: Schema.optionalKey(AdmissionObservation),
  // Missing limits are retained for pre-existing observations; present limits
  // must remain valid caller authority, never an untyped JSON value.
  limits: Schema.optionalKey(
    Schema.Struct({
      runtimeMode: RuntimeMode,
      interactionMode: ProviderInteractionMode,
    }),
  ),
});
type OriginIntent = typeof OriginIntentRecord.Type;
export const encodeReturnBinding = Schema.encodeSync(Schema.fromJsonString(ReturnBindingRecord));
export const decodeReturnBinding = Schema.decodeSync(Schema.fromJsonString(ReturnBindingRecord));
export const encodeIntent = Schema.encodeSync(Schema.fromJsonString(OriginIntentRecord));
const decodeIntent = Schema.decodeSync(Schema.fromJsonString(OriginIntentRecord));
export const encodeLaunchResult = Schema.encodeSync(
  Schema.fromJsonString(RemoteAdmissionLaunchResult),
);
export const decodeLaunchResult = Schema.decodeEffect(
  Schema.fromJsonString(RemoteAdmissionLaunchResult),
);
const encodeInlineReply = Schema.encodeSync(Schema.fromJsonString(InlineReply));
export interface ObservationRow {
  observation_key: string;
  peer_environment_id: string;
  link_generation: string;
  session_id: string;
  client_request_id: string;
  receiver_namespace: string;
  kind: "launch" | "retry" | "recovered_notice";
  root_observation_key: string;
  predecessor_observation_key: string | null;
  admission_id: string | null;
  attempt_id: string | null;
  recovered_revision: number | null;
  return_binding_json: string;
  intent_json: string;
  result_json: string | null;
  state:
    | "intent"
    | "pending"
    | "resolved"
    | "delivered"
    | "released"
    | "suppressed"
    | "closed_unknown";
  created_at: string;
  updated_at: string;
  terminal_at: string | null;
}
export const originConflict = () =>
  new OrchestratorMcpFailure({
    code: "request_conflict",
    message: "The launch observation binding is unavailable or fenced.",
  });
export const returnBinding = (row: ObservationRow): ReturnBinding =>
  decodeReturnBinding(row.return_binding_json);
export const intent = (row: ObservationRow): OriginIntent => decodeIntent(row.intent_json);

/** Same-client SQL operations. Transactional operations are named explicitly. */
export function makeOriginStore(sql: SqlClient.SqlClient) {
  const tables = makeJonesTablePresence(sql);
  const available = tables("jones_remote_origin_observations");
  const get = (key: string) =>
    sql<ObservationRow>`SELECT * FROM jones_remote_origin_observations WHERE observation_key = ${key}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  const list = () =>
    sql<ObservationRow>`SELECT * FROM jones_remote_origin_observations ORDER BY created_at, observation_key`;
  const hasLaunchForCaller = Effect.fn("OriginStore.hasLaunchForCaller")(function* (
    originThreadId: string,
    candidateRequestIds: ReadonlyArray<string>,
  ) {
    if (candidateRequestIds.length === 0 || !(yield* available)) return false;
    const rows = yield* sql<Pick<ObservationRow, "return_binding_json" | "intent_json">>`
      SELECT return_binding_json, intent_json FROM jones_remote_origin_observations
      WHERE kind = 'launch' AND client_request_id IN ${sql.in(candidateRequestIds)}`;
    // Decode every matching binding before trusting absence. An alias can also
    // belong to a different caller, which is only known after decoding it.
    const bindings = yield* Effect.try({
      try: () =>
        rows.map((row) => {
          decodeIntent(row.intent_json);
          return decodeReturnBinding(row.return_binding_json);
        }),
      catch: originConflict,
    });
    return bindings.some((binding) => binding.originThreadId === originThreadId);
  });
  const prepareInTransaction = Effect.fn("OriginStore.prepareInTransaction")(function* (
    row: ObservationRow,
  ) {
    const old = yield* get(row.observation_key);
    if (old) {
      if (
        old.peer_environment_id !== row.peer_environment_id ||
        old.session_id !== row.session_id ||
        old.link_generation !== row.link_generation ||
        old.client_request_id !== row.client_request_id ||
        old.return_binding_json !== row.return_binding_json ||
        intent(old).fingerprint !== intent(row).fingerprint
      )
        return yield* originConflict();
      return old;
    }
    const binding = returnBinding(row);
    const fence = yield* sql<{
      generation: number;
    }>`SELECT generation FROM jones_thread_result_fences WHERE origin_environment_id = 'local-waiter' AND operation_id = ${binding.originThreadId}`;
    if (row.kind !== "recovered_notice" && (fence[0]?.generation ?? 0) !== binding.waiterGeneration)
      return yield* originConflict();
    if (row.kind !== "launch") {
      const roots = yield* sql<{
        return_binding_json: string;
        session_id: string;
        peer_environment_id: string;
      }>`SELECT * FROM jones_remote_origin_return_anchors WHERE root_observation_key = ${row.root_observation_key}`;
      const root = roots[0];
      if (
        !root ||
        root.session_id !== row.session_id ||
        root.peer_environment_id !== row.peer_environment_id ||
        root.return_binding_json !== row.return_binding_json
      )
        return yield* originConflict();
      if (row.kind === "retry") {
        const predecessor =
          row.predecessor_observation_key === null
            ? undefined
            : yield* get(row.predecessor_observation_key);
        if (
          !predecessor ||
          predecessor.root_observation_key !== row.root_observation_key ||
          predecessor.session_id !== row.session_id ||
          predecessor.peer_environment_id !== row.peer_environment_id
        )
          return yield* originConflict();
      }
    }
    yield* sql`INSERT INTO jones_remote_origin_observations ${sql.insert({ ...row })}`;
    if (row.kind === "launch")
      yield* sql`INSERT INTO jones_remote_origin_return_anchors
      (root_observation_key,peer_environment_id,session_id,return_binding_json)
      VALUES (${row.root_observation_key},${row.peer_environment_id},${row.session_id},${row.return_binding_json}) ON CONFLICT DO NOTHING`;
    return row;
  });
  const updateIntent = Effect.fn("OriginStore.updateIntent")(function* (
    key: string,
    patch: Partial<OriginIntent>,
    now: string,
  ) {
    const row = yield* get(key);
    if (!row) return yield* originConflict();
    yield* sql`UPDATE jones_remote_origin_observations SET intent_json = ${encodeIntent({ ...intent(row), ...patch })}, updated_at = ${now} WHERE observation_key = ${key}`;
  });
  const pending = Effect.fn("OriginStore.pending")(function* (
    key: string,
    phase: "held" | "sent_unknown",
    now: string,
    admission?: AdmissionObservation,
  ) {
    const row = yield* get(key);
    if (!row) return yield* originConflict();
    if (row.state !== "intent" && row.state !== "pending") return;
    const updated = yield* intentWithAdmission(row, admission);
    yield* sql`UPDATE jones_remote_origin_observations
      SET state = 'pending', intent_json = ${encodeIntent({ ...updated, phase: updated.phase === "held" ? "held" : phase })}, updated_at = ${now},
        admission_id = COALESCE(admission_id, ${admission?.id ?? null})
      WHERE observation_key = ${key} AND state IN ('intent','pending')`;
  });
  const observeAdmission = Effect.fn("OriginStore.observeAdmission")(function* (
    key: string,
    admission: AdmissionObservation,
    now: string,
  ) {
    const row = yield* get(key);
    if (!row) return yield* originConflict();
    const updated = yield* intentWithAdmission(row, admission);
    if (row.admission_id === admission.id && intent(row).lastObserved?.status === admission.status)
      return;
    yield* sql`UPDATE jones_remote_origin_observations
      SET intent_json = ${encodeIntent(admission.status === "held" ? { ...updated, phase: "held" } : updated)}, updated_at = ${now},
        admission_id = COALESCE(admission_id, ${admission.id})
      WHERE observation_key = ${key}`;
  });
  const resolve = (
    key: string,
    result: RemoteAdmissionLaunchResult,
    admissionId: string | null,
    now: string,
  ) =>
    sql`UPDATE jones_remote_origin_observations SET state = 'resolved', result_json = ${encodeLaunchResult(result)}, admission_id = COALESCE(admission_id,${admissionId}), updated_at = ${now}
      WHERE observation_key = ${key} AND state IN ('intent','pending')`;
  const completeLaunchInTransaction = Effect.fn("OriginStore.completeLaunchInTransaction")(
    function* (original: ObservationRow, reply: InlineReply, now: string) {
      const row = yield* get(original.observation_key);
      if (!row || original.kind !== "launch") return yield* originConflict();
      const admission = reply.kind === "refusal" ? reply.remoteAdmission : undefined;
      const stored = yield* intentWithAdmission(row, admission);
      const expected = yield* Effect.try({ try: () => intent(original), catch: originConflict });
      if (
        row.kind !== "launch" ||
        row.root_observation_key !== row.observation_key ||
        row.peer_environment_id !== original.peer_environment_id ||
        row.link_generation !== original.link_generation ||
        row.session_id !== original.session_id ||
        row.client_request_id !== original.client_request_id ||
        row.return_binding_json !== original.return_binding_json ||
        stored.fingerprint !== expected.fingerprint
      )
        return yield* originConflict();
      const replyJson = yield* Effect.try({
        try: () => encodeInlineReply(reply),
        catch: originConflict,
      });
      if (
        row.state === "released" &&
        stored.inlineReply !== undefined &&
        encodeInlineReply(stored.inlineReply) === replyJson
      )
        return;
      if (row.state !== "intent" && row.state !== "pending") return yield* originConflict();
      const updated = yield* Effect.try({
        try: () => encodeIntent({ ...stored, inlineReply: reply }),
        catch: originConflict,
      });
      const written = yield* sql`UPDATE jones_remote_origin_observations
        SET state = 'released', intent_json = ${updated}, updated_at = ${now}, terminal_at = ${now},
          admission_id = COALESCE(admission_id, ${admission?.id ?? null})
        WHERE observation_key = ${row.observation_key} AND state IN ('intent','pending')
        RETURNING observation_key`;
      if (written.length !== 1) return yield* originConflict();
    },
  );
  const anchor = (key: string) =>
    sql<{
      return_binding_json: string;
      stopped_at: string | null;
      peer_environment_id: string;
      session_id: string;
    }>`SELECT * FROM jones_remote_origin_return_anchors WHERE root_observation_key = ${key}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  const suppressIfStoppedInTransaction = Effect.fn("OriginStore.suppressIfStoppedInTransaction")(
    function* (row: ObservationRow, now: string) {
      const binding = returnBinding(row);
      const root = yield* anchor(row.root_observation_key);
      const fence = yield* sql<{
        generation: number;
      }>`SELECT generation FROM jones_thread_result_fences WHERE origin_environment_id = 'local-waiter' AND operation_id = ${binding.originThreadId}`;
      const live =
        yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${binding.originThreadId} AND archived_at IS NULL AND deleted_at IS NULL`;
      if (
        root &&
        root.stopped_at === null &&
        (fence[0]?.generation ?? 0) === binding.waiterGeneration &&
        live.length === 1
      )
        return false;
      yield* sql`UPDATE jones_remote_origin_return_anchors SET stopped_at = COALESCE(stopped_at,${now}) WHERE root_observation_key = ${row.root_observation_key}`;
      yield* sql`UPDATE jones_remote_origin_observations SET state = 'suppressed', updated_at = ${now}, terminal_at = ${now} WHERE observation_key = ${row.observation_key} AND state IN ('intent','pending','resolved')`;
      return true;
    },
  );
  return {
    available,
    get,
    list,
    hasLaunchForCaller,
    prepareInTransaction,
    updateIntent,
    pending,
    observeAdmission,
    resolve,
    completeLaunchInTransaction,
    anchor,
    suppressIfStoppedInTransaction,
  };
}

const intentWithAdmission = Effect.fn("OriginStore.intentWithAdmission")(function* (
  row: ObservationRow,
  admission?: AdmissionObservation,
) {
  const current = yield* Effect.try({ try: () => intent(row), catch: originConflict });
  if (admission === undefined) return current;
  if (
    (row.admission_id !== null && row.admission_id !== admission.id) ||
    (current.lastObserved !== undefined &&
      (current.lastObserved.id !== admission.id ||
        current.lastObserved.bindingDigest !== admission.bindingDigest))
  )
    return yield* originConflict();
  const { id, bindingDigest, status } = admission;
  return { ...current, lastObserved: { id, bindingDigest, status } };
});

/** Called only by DependencyStore.admitWake inside EventSink's message/receipt transaction. */
export const admitOriginWake = Effect.fn("OriginStore.admitWake")(function* (
  sql: SqlClient.SqlClient,
  input: OriginWakeCommit,
) {
  const store = makeOriginStore(sql);
  const row = yield* store.get(input.observationKey);
  if (!row || row.state !== "resolved" || !intent(row).registered || row.result_json === null)
    return yield* originConflict();
  const binding = returnBinding(row);
  if (
    binding.originThreadId !== input.waiterThreadId ||
    binding.waiterGeneration !== input.generation ||
    row.link_generation !== input.linkGeneration ||
    row.session_id !== input.sessionId ||
    (yield* store.suppressIfStoppedInTransaction(row, input.committedAt))
  )
    return yield* originConflict();
  const accepted =
    yield* sql`UPDATE jones_remote_origin_observations SET state = 'delivered', updated_at = ${input.committedAt}, terminal_at = ${input.committedAt}
    WHERE observation_key = ${input.observationKey} AND state = 'resolved' RETURNING observation_key`;
  if (accepted.length !== 1) return yield* originConflict();
  // The durable command receipt owns message identity; the Jones row owns delivery identity.
  yield* sql`UPDATE jones_remote_origin_return_anchors SET resolved_at = ${input.committedAt} WHERE root_observation_key = ${row.root_observation_key}`;
  return ThreadId.make(binding.originThreadId);
});
