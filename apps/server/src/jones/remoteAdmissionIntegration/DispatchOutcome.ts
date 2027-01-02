import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import type { RemoteAdmissionDispatchResult } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { makeRemoteSendReceiptStore } from "../orchestration/RemoteSendReceiptStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { noEffectFailures } from "../threadResultDependencies/AdmissionObservation.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";
import { decodeJson, encodeJson } from "./json.ts";

/**
 * Classification of a dispatched non-launch request from its stored handler result and the
 * receiver's own durable receipts. Everything here is read-only: it never runs a handler, never
 * rewrites a stored result, and never infers an effect from a handler return value alone.
 */
export type DispatchClassification = RemoteAdmissionDispatchResult;
export interface StoredDispatch {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly declaredFailure?: true;
}

/** Stored failure text is bounded; a raw error, stack or unbounded message never reaches a client. */
export const DISPATCH_MESSAGE_LIMIT = 500;

const decodeFailure = Schema.decodeUnknownOption(OrchestratorMcpFailure);
const DeclaredFailureSummary = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
const decodeDeclaredFailure = Schema.decodeUnknownOption(DeclaredFailureSummary);
// Historical successful dispatches can contain only the success bit.
const StoredDispatchResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.optionalKey(Schema.Unknown) }),
  Schema.Struct({
    ok: Schema.Literal(false),
    value: Schema.Unknown,
    declaredFailure: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
const decodeStoredDispatch = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredDispatchResult),
);

// The live handler failure is a tagged class instance while a stored one is parsed JSON. Normalize
// through the persisted representation so both classify identically.
const failureOf = (value: unknown): OrchestratorMcpFailure | null => {
  try {
    return Option.getOrNull(decodeFailure(decodeJson(encodeJson(value))));
  } catch {
    return null;
  }
};
const declaredFailureOf = (value: unknown) => {
  try {
    return Option.getOrNull(decodeDeclaredFailure(decodeJson(encodeJson(value))));
  } catch {
    return null;
  }
};
const boundText = (text: string | null | undefined) =>
  text === null || text === undefined ? null : [...text].slice(0, DISPATCH_MESSAGE_LIMIT).join("");

interface ReceiptRow {
  readonly status: string;
  readonly aggregate_kind: string;
  readonly aggregate_id: string;
  readonly command_type: string;
}

/** The MCP send's own receipt, from the immutable envelope identity. Null when absent; fails when unreadable. */
const readSendReceipt = (sql: SqlClient.SqlClient, record: RemoteAdmissionRecord) => {
  const payload = record.envelope.payload as {
    params?: { clientRequestId?: unknown; threadId?: unknown };
    invocation?: { requestNamespace?: unknown };
  } | null;
  const clientRequestId = payload?.params?.clientRequestId;
  const threadId = payload?.params?.threadId;
  const namespace = payload?.invocation?.requestNamespace;
  if (
    record.envelope.operation !== "t3_thread_send" ||
    typeof clientRequestId !== "string" ||
    typeof threadId !== "string" ||
    typeof namespace !== "string"
  )
    return undefined;
  const { commandId } = threadSendIdentity(namespace, clientRequestId);
  return sql<ReceiptRow>`SELECT status, aggregate_kind, aggregate_id, command_type
    FROM orchestration_command_receipts WHERE command_id = ${commandId}`.pipe(
    Effect.map((rows) => {
      const receipt = rows[0];
      if (receipt === undefined) return { kind: "absent" as const };
      return receipt.aggregate_kind === "thread" &&
        receipt.aggregate_id === threadId &&
        receipt.command_type === "message.dispatch"
        ? { kind: "matched" as const, status: receipt.status, namespace, params: payload?.params }
        : { kind: "mismatch" as const };
    }),
    Effect.orElseSucceed(() => ({ kind: "unreadable" as const })),
  );
};

export const classifyNonLaunchDispatch = Effect.fn("RemoteAdmission.classifyNonLaunchDispatch")(
  function* (sql: SqlClient.SqlClient, record: RemoteAdmissionRecord, saved: StoredDispatch) {
    if (saved.ok)
      return {
        outcome: "success",
        reasonCode: "dispatched",
        errorCode: null,
        message: null,
      } satisfies DispatchClassification;
    const failure = failureOf(saved.value);
    const declared =
      failure === null && saved.declaredFailure === true ? declaredFailureOf(saved.value) : null;
    const errorCode = failure?.code ?? declared?.code ?? declared?._tag ?? null;
    const message = boundText(failure?.message ?? declared?.message);
    const unknown = (reasonCode: string): DispatchClassification => ({
      outcome: "unknown",
      reasonCode,
      errorCode,
      message,
    });
    const receiptRead = readSendReceipt(sql, record);
    const receipt = receiptRead === undefined ? undefined : yield* receiptRead;
    if (receipt?.kind === "unreadable") return unknown("receipt_unavailable");
    if (receipt?.kind === "mismatch") return unknown("receipt_mismatch");
    if (receipt?.kind === "matched") {
      if (receipt.status === "rejected")
        return {
          outcome: "failure",
          reasonCode: failure?.code ?? "send_rejected",
          errorCode: failure?.code ?? "send_rejected",
          message,
        } satisfies DispatchClassification;
      if (receipt.status === "accepted") {
        // The command ID is stable across request-key reuse. Require the send ledger to
        // bind its acceptance to these arguments before reporting delivery.
        const binding = yield* makeRemoteSendReceiptStore(sql, makeJonesTablePresence(sql))
          .matchAccepted(receipt.namespace, receipt.params)
          .pipe(Effect.orElseSucceed(() => "unreadable" as const));
        if (binding === "digest_mismatch" && failure?.code === "request_conflict")
          return {
            outcome: "failure",
            reasonCode: failure.code,
            errorCode: failure.code,
            message,
          } satisfies DispatchClassification;
        if (binding !== "matched") return unknown(failure?.code ?? "dispatch_outcome_unknown");
        return {
          outcome: "success",
          reasonCode: "delivered_handler_error",
          errorCode: failure?.code ?? null,
          message,
        } satisfies DispatchClassification;
      }
      return unknown("receipt_status_unrecognized");
    }
    // No receipt (or not a correlated send): only a failure raised before any effect is conclusive.
    // An ambiguous `orchestration_error`, including an interrupted dispatch, stays unknown.
    if (failure !== null && noEffectFailures.has(failure.code))
      return {
        outcome: "failure",
        reasonCode: failure.code,
        errorCode: failure.code,
        message,
      } satisfies DispatchClassification;
    return unknown(errorCode ?? "dispatch_outcome_unknown");
  },
);

export const readStoredDispatch = Effect.fn("RemoteAdmission.readStoredDispatch")(function* (
  sql: SqlClient.SqlClient,
  admissionId: string,
) {
  const rows = yield* sql<{
    result_json: string;
  }>`SELECT result_json FROM jones_remote_admission_results WHERE admission_id = ${admissionId}`;
  return rows[0] ? yield* decodeStoredDispatch(rows[0].result_json) : null;
});

/**
 * Review-visible classification of a settled non-launch request, from the stored extension
 * outcome plus current read-only evidence. A stored outcome the evidence no longer agrees
 * with is reported as stored, so the item never contradicts the tab it appears in.
 */
export const readDispatchResult = Effect.fn("RemoteAdmission.readDispatchResult")(function* (
  sql: SqlClient.SqlClient,
  record: RemoteAdmissionRecord,
  storedOutcome: string | null,
) {
  if (record.status !== "dispatched" || record.envelope.operation === "t3_thread_launch")
    return null;
  const saved = yield* readStoredDispatch(sql, record.id);
  if (saved === null) return null;
  const fresh = yield* classifyNonLaunchDispatch(sql, record, saved);
  const outcome =
    storedOutcome === "success" || storedOutcome === "failure" ? storedOutcome : "unknown";
  return fresh.outcome === outcome
    ? fresh
    : ({ ...fresh, outcome, reasonCode: "evidence_changed" } satisfies DispatchClassification);
});

export const isUnresolvedDispatchOutcome = (outcome: string | null | undefined) =>
  outcome === undefined || outcome === null || outcome === "unknown";

/**
 * Settle an unresolved non-launch outcome that stored evidence now proves. Updates only the
 * extension's outcome (and its terminal time); the stored handler result, receipts and peer
 * notices are never touched, and no handler runs. An already conclusive outcome stays unchanged.
 */
export const reconcileDispatchOutcome = Effect.fn("RemoteAdmission.reconcileDispatchOutcome")(
  function* (
    sql: SqlClient.SqlClient,
    record: RemoteAdmissionRecord,
    now: string,
    onChanged: (admissionId: string, now: string) => Effect.Effect<void, SqlError.SqlError>,
  ) {
    if (record.status !== "dispatched" || record.envelope.operation === "t3_thread_launch")
      return { status: "ineligible" as const };
    const ext = (yield* sql<{
      outcome: string | null;
    }>`SELECT outcome FROM jones_remote_admission_extensions WHERE admission_id = ${record.id}`)[0];
    if (!isUnresolvedDispatchOutcome(ext?.outcome)) return { status: "ineligible" as const };
    const saved = yield* readStoredDispatch(sql, record.id);
    if (saved === null) return { status: "ineligible" as const };
    const classification = yield* classifyNonLaunchDispatch(sql, record, saved);
    if (classification.outcome === "unknown")
      return { status: "inconclusive" as const, classification };
    const updated =
      yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome,terminal_at)
      VALUES(${record.id},${classification.outcome},${now})
      ON CONFLICT(admission_id) DO UPDATE SET outcome=excluded.outcome,
        terminal_at=COALESCE(jones_remote_admission_extensions.terminal_at,excluded.terminal_at)
      WHERE jones_remote_admission_extensions.outcome IS NULL
        OR jones_remote_admission_extensions.outcome = 'unknown'
      RETURNING admission_id`;
    if (updated.length === 0) return { status: "ineligible" as const };
    yield* onChanged(record.id, now);
    return { status: "reconciled" as const, classification };
  },
);
