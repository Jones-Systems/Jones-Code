import { expect, it } from "@effect/vitest";
import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import events from "../../persistence/Migrations/001_OrchestrationEvents.ts";
import receipts from "../../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import core from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import integration from "../persistence/Migrations/118_JonesRemoteAdmissionIntegration.ts";
import review from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import sendReceipts from "../persistence/Migrations/163_JonesRemoteSendReceipts.ts";
import { noEffectFailures } from "../threadResultDependencies/AdmissionObservation.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";
import {
  DISPATCH_MESSAGE_LIMIT,
  classifyNonLaunchDispatch,
  readDispatchResult,
  readStoredDispatch,
  reconcileDispatchOutcome,
} from "./DispatchOutcome.ts";
import { writeAcceptedSendReceipt } from "./receiver.testkit.ts";

const now = "2026-11-16T00:00:00.000Z";
const later = "2026-11-16T01:00:00.000Z";
const memory = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* core;
    yield* integration;
    yield* review;
    yield* sendReceipts;
    yield* events;
    yield* receipts;
    yield* sql`ALTER TABLE orchestration_command_receipts ADD COLUMN command_type TEXT NOT NULL DEFAULT 'legacy'`;
  }),
).pipe(Layer.provideMerge(Sqlite.layer({ filename: ":memory:" })));

const sendArgs = (id: string) => ({
  clientRequestId: `request-${id}`,
  threadId: "target",
  message: "Original message",
});
const recordOf = (
  id: string,
  operation: string,
  options: {
    readonly status?: "dispatched" | "held";
    readonly params?: Readonly<Record<string, unknown>>;
  } = {},
): RemoteAdmissionRecord => ({
  id,
  idempotencyKey: `key-${id}`,
  requestDigest: "a".repeat(64),
  bindingDigest: "b".repeat(64),
  status: options.status ?? "dispatched",
  commandId: options.status === "held" ? null : `admission:${id}`,
  reason: null,
  category: null,
  resolvedBy: null,
  resolvedAt: null,
  createdAt: now,
  updatedAt: now,
  envelope: {
    identity: { clientId: "session", linkId: "session" },
    operation,
    payload: {
      params: { ...sendArgs(id), ...options.params },
      invocation: { environmentId: "receiver", requestNamespace: "client:session" },
    },
    target: {
      projectId: null,
      threadId: "target",
      runtimeMode: "auto",
      interactionMode: "default",
    },
    receiverPolicy: { enabled: false, revision: "policy", modelSelection: null },
  },
});
const sendOf = (id: string) => recordOf(id, "t3_thread_send");
const commandIdOf = (record: RemoteAdmissionRecord) =>
  threadSendIdentity("client:session", `request-${record.id}`).commandId;
const failure = (code: string, message = "synthetic failure") => ({
  ok: false,
  value: { _tag: "OrchestratorMcpFailure", code, message },
});
const insertAdmission = (sql: SqlClient.SqlClient, record: RemoteAdmissionRecord) =>
  sql`INSERT INTO jones_remote_admissions(id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,command_id,created_at,updated_at)
    VALUES(${record.id},'session',${record.idempotencyKey},${record.requestDigest},${record.bindingDigest},${JSON.stringify(record.envelope)},${record.status},${record.commandId},${now},${now})`;
const storeResult = (sql: SqlClient.SqlClient, id: string, result: unknown) =>
  sql`INSERT INTO jones_remote_admission_results VALUES(${id},${JSON.stringify(result)})`;
const storeExtension = (
  sql: SqlClient.SqlClient,
  id: string,
  outcome: string | null,
  terminalAt: string | null = null,
) =>
  sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome,terminal_at) VALUES(${id},${outcome},${terminalAt})`;
const receipt = (
  sql: SqlClient.SqlClient,
  record: RemoteAdmissionRecord,
  status: string,
  overrides: { readonly aggregateId?: string; readonly commandType?: string } = {},
) =>
  sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,
    result_sequence,status,error,command_type) VALUES(${commandIdOf(record)},'thread',${overrides.aggregateId ?? "target"},${now},0,${status},NULL,${overrides.commandType ?? "message.dispatch"})`;
const classify = (
  sql: SqlClient.SqlClient,
  record: RemoteAdmissionRecord,
  saved: { readonly ok: boolean; readonly value: unknown },
) => classifyNonLaunchDispatch(sql, record, saved);

it.effect("a successful handler result is a success with no error", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    expect(yield* classify(sql, sendOf("ok"), { ok: true, value: { delivered: true } })).toEqual({
      outcome: "success",
      reasonCode: "dispatched",
      errorCode: null,
      message: null,
    });
  }).pipe(Effect.provide(memory)),
);

it.effect("a rejected send receipt makes a wrapped orchestration_error a failure", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = sendOf("steer");
    // A waiting steer is rejected by the orchestrator and surfaces as an ambiguous wrapped error.
    yield* receipt(sql, record, "rejected");
    expect(
      yield* classify(sql, record, failure("orchestration_error", "thread is waiting")),
    ).toEqual({
      outcome: "failure",
      reasonCode: "orchestration_error",
      errorCode: "orchestration_error",
      message: "thread is waiting",
    });
    // A rejection with an unreadable failure still classifies from the receipt alone.
    expect(yield* classify(sql, record, { ok: false, value: "not a failure" })).toMatchObject({
      outcome: "failure",
      reasonCode: "send_rejected",
      errorCode: "send_rejected",
      message: null,
    });
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "an accepted send receipt keeps the message delivered despite a later handler error",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const record = recordOf("delivered", "t3_thread_send", {
        params: { environmentId: "route" },
      });
      yield* receipt(sql, record, "accepted");
      yield* writeAcceptedSendReceipt(sql, "client:session", sendArgs(record.id));
      expect(
        yield* classify(sql, record, failure("orchestration_error", "after delivery")),
      ).toEqual({
        outcome: "success",
        reasonCode: "delivered_handler_error",
        errorCode: "orchestration_error",
        message: "after delivery",
      });
      // Receipt authority also wins over a failure code that would otherwise prove no effect.
      expect(yield* classify(sql, record, failure("capability_denied"))).toMatchObject({
        outcome: "success",
        reasonCode: "delivered_handler_error",
      });
    }).pipe(Effect.provide(memory)),
);

it.effect("an accepted send from before admission cannot prove delivery of changed arguments", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = recordOf("reused-key", "t3_thread_send", {
      params: { message: "Different message" },
    });
    yield* receipt(sql, record, "accepted");
    yield* writeAcceptedSendReceipt(sql, "client:session", sendArgs(record.id));
    expect(yield* classify(sql, record, failure("request_conflict"))).toMatchObject({
      outcome: "failure",
      reasonCode: "request_conflict",
    });
    expect(yield* classify(sql, record, failure("orchestration_error"))).toMatchObject({
      outcome: "unknown",
      reasonCode: "orchestration_error",
    });
  }).pipe(Effect.provide(memory)),
);

it.effect("acceptance without a send binding stays unknown on current and legacy databases", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = sendOf("unbound");
    yield* receipt(sql, record, "accepted");
    const saved = failure("orchestration_error");
    const expected = { outcome: "unknown", reasonCode: "orchestration_error" };
    expect(yield* classify(sql, record, saved)).toMatchObject(expected);
    yield* sql`DROP TABLE jones_remote_send_receipts`;
    expect(yield* classify(sql, record, saved)).toMatchObject(expected);
  }).pipe(Effect.provide(memory)),
);

it.effect("every failure raised before any effect is a conclusive failure without a receipt", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const code of noEffectFailures)
      for (const operation of ["t3_thread_send", "t3_thread_interrupt"]) {
        const record = recordOf(`no-effect-${operation}`, operation);
        expect(yield* classify(sql, record, failure(code, `refused: ${code}`))).toEqual({
          outcome: "failure",
          reasonCode: code,
          errorCode: code,
          message: `refused: ${code}`,
        });
      }
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "an ambiguous or unreadable failure without a receipt stays unknown, never a failure",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const code of ["orchestration_error", "request_conflict", "launch_fenced"])
        for (const record of [
          sendOf("ambiguous"),
          recordOf("ambiguous-other", "t3_thread_interrupt"),
        ])
          expect(yield* classify(sql, record, failure(code))).toMatchObject({
            outcome: "unknown",
            reasonCode: code,
            errorCode: code,
          });
      for (const value of [null, "interrupted", { code: "orchestration_error" }, 17])
        expect(yield* classify(sql, sendOf("garbled"), { ok: false, value })).toEqual({
          outcome: "unknown",
          reasonCode: "dispatch_outcome_unknown",
          errorCode: null,
          message: null,
        });
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "a stored declared tool failure stays unknown while preserving its bounded code and message",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const record = recordOf("settings-declared", "t3_settings_update");
      const declared = {
        ok: false,
        declaredFailure: true as const,
        value: {
          _tag: "AgentSettingsError",
          code: "invalid_value",
          key: "sidebarButtons",
          message: "Setting sidebarButtons has an invalid value.",
        },
      };
      expect(yield* classifyNonLaunchDispatch(sql, record, declared)).toEqual({
        outcome: "unknown",
        reasonCode: "invalid_value",
        errorCode: "invalid_value",
        message: "Setting sidebarButtons has an invalid value.",
      });
      // Without declaredFailure: true, an arbitrary tagged object is not trusted as a declared failure.
      expect(
        yield* classifyNonLaunchDispatch(sql, record, { ok: false, value: declared.value }),
      ).toEqual({
        outcome: "unknown",
        reasonCode: "dispatch_outcome_unknown",
        errorCode: null,
        message: null,
      });
      // Long declared failure messages remain bounded by code point.
      const long = "😀".repeat(DISPATCH_MESSAGE_LIMIT + 10);
      const bounded = yield* classifyNonLaunchDispatch(sql, record, {
        ok: false,
        declaredFailure: true,
        value: { _tag: "AgentSettingsError", code: "invalid_value", message: long },
      });
      expect(bounded.message).toBe("😀".repeat(DISPATCH_MESSAGE_LIMIT));
    }).pipe(Effect.provide(memory)),
);

it.effect("a receipt for another thread or command type is a mismatch, not an outcome", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const otherThread = sendOf("other-thread");
    yield* receipt(sql, otherThread, "rejected", { aggregateId: "someone-else" });
    expect(yield* classify(sql, otherThread, failure("orchestration_error"))).toMatchObject({
      outcome: "unknown",
      reasonCode: "receipt_mismatch",
    });
    const otherType = sendOf("other-type");
    yield* receipt(sql, otherType, "accepted", { commandType: "thread.create" });
    expect(yield* classify(sql, otherType, failure("capability_denied"))).toMatchObject({
      outcome: "unknown",
      reasonCode: "receipt_mismatch",
    });
    const odd = sendOf("odd-status");
    yield* receipt(sql, odd, "pending");
    expect(yield* classify(sql, odd, failure("orchestration_error"))).toMatchObject({
      outcome: "unknown",
      reasonCode: "receipt_status_unrecognized",
    });
  }).pipe(Effect.provide(memory)),
);

it.effect("an unreadable receipt journal is never read as absence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_command_receipts`;
    // Even a failure that would prove no effect cannot be trusted without the journal.
    expect(yield* classify(sql, sendOf("blind"), failure("capability_denied"))).toMatchObject({
      outcome: "unknown",
      reasonCode: "receipt_unavailable",
    });
    // A request that has no correlated send never reads the journal.
    expect(
      yield* classify(
        sql,
        recordOf("blind-other", "t3_thread_interrupt"),
        failure("capability_denied"),
      ),
    ).toMatchObject({ outcome: "failure" });
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "a send without a correlatable identity reads no receipt and falls back to the code",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const record = sendOf("uncorrelated");
      const withoutKey = {
        ...record,
        envelope: { ...record.envelope, payload: { params: { threadId: "target" } } },
      } as RemoteAdmissionRecord;
      expect(yield* classify(sql, withoutKey, failure("orchestration_error"))).toMatchObject({
        outcome: "unknown",
        reasonCode: "orchestration_error",
      });
      expect(yield* classify(sql, withoutKey, failure("thread_not_found"))).toMatchObject({
        outcome: "failure",
      });
    }).pipe(Effect.provide(memory)),
);

it.effect("stored failure text is bounded by code point and never carries a raw error", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const long = "😀".repeat(DISPATCH_MESSAGE_LIMIT + 100);
    const bounded = yield* classify(sql, sendOf("long"), failure("capability_denied", long));
    expect(bounded.message).not.toBeNull();
    expect([...bounded.message!]).toHaveLength(DISPATCH_MESSAGE_LIMIT);
    expect(bounded.message).toBe("😀".repeat(DISPATCH_MESSAGE_LIMIT));
    const exact = "x".repeat(DISPATCH_MESSAGE_LIMIT);
    expect(
      (yield* classify(sql, sendOf("exact"), failure("capability_denied", exact))).message,
    ).toBe(exact);
    // Extra stored fields (a stack, a cause) are not part of the classification.
    const noisy = yield* classify(sql, sendOf("noisy"), {
      ok: false,
      value: {
        ...failure("capability_denied").value,
        stack: "at secret (/private/path:1:1)",
        cause: { token: "x" },
      },
    });
    expect(JSON.stringify(noisy)).not.toContain("secret");
    expect(JSON.stringify(noisy)).not.toContain("token");
  }).pipe(Effect.provide(memory)),
);

it.effect("a live tagged handler failure and its stored JSON classify identically", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const live = new OrchestratorMcpFailure({ code: "capability_denied", message: "denied" });
    const fromLive = yield* classify(sql, sendOf("live"), { ok: false, value: live });
    const fromStored = yield* classify(sql, sendOf("live"), {
      ok: false,
      value: JSON.parse(JSON.stringify(live)),
    });
    expect(fromLive).toEqual(fromStored);
    expect(fromLive).toMatchObject({ outcome: "failure", errorCode: "capability_denied" });
  }).pipe(Effect.provide(memory)),
);

it.effect("stored dispatch results are read only for the admission that owns them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = sendOf("stored");
    yield* insertAdmission(sql, record);
    expect(yield* readStoredDispatch(sql, record.id)).toBeNull();
    yield* storeResult(sql, record.id, failure("orchestration_error"));
    expect(yield* readStoredDispatch(sql, record.id)).toMatchObject({ ok: false });
    expect(yield* readStoredDispatch(sql, "another")).toBeNull();
    // The column only holds valid JSON, so an unreadable result is one of the wrong shape.
    yield* sql`UPDATE jones_remote_admission_results SET result_json='{"unexpected":true}'`;
    expect((yield* readStoredDispatch(sql, record.id).pipe(Effect.result))._tag).toBe("Failure");
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "review classification applies only to a dispatched non-launch request with a result",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const send = sendOf("review");
      yield* insertAdmission(sql, send);
      expect(yield* readDispatchResult(sql, send, "unknown")).toBeNull();
      yield* storeResult(sql, send.id, failure("orchestration_error"));
      expect(yield* readDispatchResult(sql, send, "unknown")).toMatchObject({
        outcome: "unknown",
        reasonCode: "orchestration_error",
      });
      // Launches have their own recovery diagnosis and are never classified here.
      expect(
        yield* readDispatchResult(sql, recordOf("launch", "t3_thread_launch"), "unknown"),
      ).toBeNull();
      expect(
        yield* readDispatchResult(
          sql,
          recordOf("held", "t3_thread_send", { status: "held" }),
          null,
        ),
      ).toBeNull();
      // A stored outcome the evidence no longer supports is reported as stored, never rewritten.
      yield* receipt(sql, send, "rejected");
      expect(yield* readDispatchResult(sql, send, "unknown")).toMatchObject({
        outcome: "unknown",
        reasonCode: "evidence_changed",
      });
      expect(yield* readDispatchResult(sql, send, "failure")).toMatchObject({
        outcome: "failure",
        reasonCode: "orchestration_error",
      });
      expect(yield* readDispatchResult(sql, send, null)).toMatchObject({ outcome: "unknown" });
    }).pipe(Effect.provide(memory)),
);

const reconcile = (sql: SqlClient.SqlClient, record: RemoteAdmissionRecord, at = later) => {
  const changed: Array<readonly [string, string]> = [];
  return reconcileDispatchOutcome(sql, record, at, (id, when) =>
    Effect.sync(() => {
      changed.push([id, when]);
    }),
  ).pipe(Effect.map((settled) => ({ settled, changed })));
};
const extensionOf = (sql: SqlClient.SqlClient, id: string) =>
  sql<{
    outcome: string | null;
    terminal_at: string | null;
  }>`SELECT outcome,terminal_at FROM jones_remote_admission_extensions WHERE admission_id=${id}`.pipe(
    Effect.map((rows) => rows[0]),
  );

it.effect("reconciliation settles an unknown outcome only from proof and is idempotent", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = sendOf("reconcile");
    yield* insertAdmission(sql, record);
    const stored = failure("orchestration_error");
    yield* storeResult(sql, record.id, stored);
    yield* storeExtension(sql, record.id, "unknown");
    // Without a receipt the same ambiguous error stays unknown and nothing is written.
    const open = yield* reconcile(sql, record);
    expect(open.settled.status).toBe("inconclusive");
    expect(open.changed).toEqual([]);
    expect(yield* extensionOf(sql, record.id)).toEqual({ outcome: "unknown", terminal_at: null });
    // The orchestrator's own rejected receipt later proves the failure.
    yield* receipt(sql, record, "rejected");
    const settled = yield* reconcile(sql, record);
    expect(settled.settled).toMatchObject({
      status: "reconciled",
      classification: { outcome: "failure" },
    });
    expect(settled.changed).toEqual([[record.id, later]]);
    expect(yield* extensionOf(sql, record.id)).toEqual({ outcome: "failure", terminal_at: later });
    // Replaying changes nothing and notifies nobody.
    const replay = yield* reconcile(sql, record, "2026-11-16T02:00:00.000Z");
    expect(replay.settled.status).toBe("ineligible");
    expect(replay.changed).toEqual([]);
    expect(yield* extensionOf(sql, record.id)).toEqual({ outcome: "failure", terminal_at: later });
    // The handler's stored result is never rewritten and no peer notice is produced.
    expect(yield* sql`SELECT result_json FROM jones_remote_admission_results`).toEqual([
      { result_json: JSON.stringify(stored) },
    ]);
    expect(yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).toEqual([]);
  }).pipe(Effect.provide(memory)),
);

it.effect("reconciliation keeps an earlier terminal time and settles no-effect failures", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = recordOf("terminal", "t3_thread_interrupt");
    yield* insertAdmission(sql, record);
    yield* storeResult(sql, record.id, failure("capability_denied"));
    yield* storeExtension(sql, record.id, "unknown", now);
    const settled = yield* reconcile(sql, record);
    expect(settled.settled.status).toBe("reconciled");
    expect(yield* extensionOf(sql, record.id)).toEqual({ outcome: "failure", terminal_at: now });
    // A success proved by an accepted receipt settles the other way.
    const delivered = sendOf("delivered-late");
    yield* insertAdmission(sql, delivered);
    yield* storeResult(sql, delivered.id, failure("orchestration_error"));
    yield* storeExtension(sql, delivered.id, "unknown");
    yield* receipt(sql, delivered, "accepted");
    yield* writeAcceptedSendReceipt(sql, "client:session", sendArgs(delivered.id));
    expect((yield* reconcile(sql, delivered)).settled).toMatchObject({
      status: "reconciled",
      classification: { outcome: "success", reasonCode: "delivered_handler_error" },
    });
    expect((yield* extensionOf(sql, delivered.id))?.outcome).toBe("success");
  }).pipe(Effect.provide(memory)),
);

it.effect("reconciliation never touches ineligible rows and never reads a missing result", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const launch = recordOf("launch-row", "t3_thread_launch");
    const held = recordOf("held-row", "t3_thread_send", { status: "held" });
    const classified = sendOf("classified");
    const bare = sendOf("no-result");
    for (const row of [launch, held, classified, bare]) yield* insertAdmission(sql, row);
    for (const row of [launch, held, classified])
      yield* storeResult(sql, row.id, failure("capability_denied"));
    for (const row of [launch, held, bare]) yield* storeExtension(sql, row.id, "unknown");
    yield* storeExtension(sql, classified.id, "success");
    for (const row of [launch, held, classified, bare]) {
      const settled = yield* reconcile(sql, row);
      expect(settled.settled.status, row.id).toBe("ineligible");
      expect(settled.changed, row.id).toEqual([]);
    }
    expect((yield* extensionOf(sql, classified.id))?.outcome).toBe("success");
    expect((yield* extensionOf(sql, launch.id))?.outcome).toBe("unknown");
    expect((yield* extensionOf(sql, bare.id))?.outcome).toBe("unknown");
  }).pipe(Effect.provide(memory)),
);

it.effect.each([false, true])(
  "reconciliation upserts historical outcomes from durable evidence (empty extension: %s)",
  (hasExtension) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const record = sendOf("historical");
      yield* insertAdmission(sql, record);
      yield* storeResult(sql, record.id, failure("orchestration_error"));
      if (hasExtension) yield* storeExtension(sql, record.id, null, now);
      expect((yield* reconcile(sql, record)).settled.status).toBe("inconclusive");
      expect(yield* extensionOf(sql, record.id)).toEqual(
        hasExtension ? { outcome: null, terminal_at: now } : undefined,
      );
      yield* receipt(sql, record, "accepted");
      yield* writeAcceptedSendReceipt(sql, "client:session", sendArgs(record.id));
      expect((yield* reconcile(sql, record)).settled.status).toBe("reconciled");
      expect(yield* extensionOf(sql, record.id)).toEqual({
        outcome: "success",
        terminal_at: hasExtension ? now : later,
      });
      expect((yield* reconcile(sql, record)).changed).toEqual([]);
    }).pipe(Effect.provide(memory)),
);
