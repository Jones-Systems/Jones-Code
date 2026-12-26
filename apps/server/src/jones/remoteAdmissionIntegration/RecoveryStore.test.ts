import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import events from "../../persistence/Migrations/001_OrchestrationEvents.ts";
import receipts from "../../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import core from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import integration from "../persistence/Migrations/118_JonesRemoteAdmissionIntegration.ts";
import review from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import sendReceipts from "../persistence/Migrations/163_JonesRemoteSendReceipts.ts";
import { makeReceiverAccess } from "../remoteAdmission/ReceiverAccess.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";
import { makeRecoveryStore, type ReceiverRecoveryEvidence } from "./RecoveryStore.ts";
import {
  classifyLaunchEvidence,
  recoveryIdentities,
  type LaunchEvidenceInput,
} from "./LaunchRecovery.ts";
import { writeAcceptedSendReceipt } from "./receiver.testkit.ts";
const now = "2026-11-16T00:00:00.000Z";
const defaultRecord: RemoteAdmissionRecord = {
  id: "predecessor",
  idempotencyKey: "old-key",
  requestDigest: "a".repeat(64),
  bindingDigest: "b".repeat(64),
  status: "dispatched",
  commandId: "admission:predecessor",
  reason: null,
  category: null,
  resolvedBy: null,
  resolvedAt: null,
  createdAt: now,
  updatedAt: now,
  envelope: {
    identity: { clientId: "session", linkId: "session" },
    operation: "t3_thread_launch",
    payload: {
      params: { clientRequestId: "original-key", projectId: "project" },
      invocation: { environmentId: "receiver", requestNamespace: "client:session" },
    },
    target: {
      projectId: "project",
      threadId: null,
      runtimeMode: "auto",
      interactionMode: "default",
    },
    receiverPolicy: { enabled: false, revision: "policy", modelSelection: null },
  },
};
const record = defaultRecord;
const ids = recoveryIdentities("session", "original-key");
const proof = (): LaunchEvidenceInput => ({
  keyed: true,
  abandonedClaim: true,
  readsComplete: true,
  liveClaim: false,
  expectedProjectId: "project",
  initialMessageRequested: false,
  observedAt: now,
  hashed: {
    commandId: ids.hashed,
    creation: null,
    creationProjectId: null,
    message: null,
    shell: null,
    claimMatches: true,
  },
  legacy: {
    commandId: ids.legacy,
    creation: null,
    creationProjectId: null,
    message: null,
    shell: null,
    claimMatches: true,
  },
});
const memory = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* core;
    yield* integration;
    yield* review;
    yield* sendReceipts;
    // Receiver-owned orchestration journal, needed to read a send's own receipt.
    yield* events;
    yield* receipts;
    yield* sql`ALTER TABLE orchestration_command_receipts ADD COLUMN command_type TEXT NOT NULL DEFAULT 'legacy'`;
  }),
).pipe(Layer.provideMerge(Sqlite.layer({ filename: ":memory:" })));
const failed = (code: string, message = "unknown") =>
  JSON.stringify({ ok: false, value: { _tag: "OrchestratorMcpFailure", code, message } });
interface SetupOptions {
  readonly authorized?: (target: RemoteAdmissionRecord["envelope"]["target"]) => boolean;
  readonly record?: RemoteAdmissionRecord;
  readonly result?: string;
}
const setup = (read: ReceiverRecoveryEvidence["Service"]["read"], options: SetupOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = options.record ?? defaultRecord;
    yield* sql`INSERT INTO jones_remote_admissions(id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,command_id,created_at,updated_at)
    VALUES(${record.id},'session',${record.idempotencyKey},${record.requestDigest},${record.bindingDigest},${JSON.stringify(record.envelope)},${record.status},${record.commandId},${now},${now})`;
    yield* sql`INSERT INTO jones_remote_admission_results VALUES(${record.id},${
      options.result ?? failed("orchestration_error")
    })`;
    yield* sql`INSERT INTO jones_remote_admission_policy VALUES(1,${JSON.stringify(record.envelope.receiverPolicy)})`;
    yield* sql`INSERT INTO jones_remote_peer_capabilities VALUES('session','generation','{"retryObservation":"jones.remote-admission-retry-observation/v1","recoveredResultObservation":"jones.remote-admission-recovered-result/v1"}',${now})`;
    const access = makeReceiverAccess(sql);
    const store = makeRecoveryStore(
      sql,
      {
        access,
        get: (id) => Effect.succeed(id === record.id ? record : null),
      },
      {
        read,
        authorize: (current) =>
          Effect.succeed(options.authorized?.(current.envelope.target) ?? true),
        root: () =>
          Effect.succeed({
            rootObservationKey: "root",
            returnRouteKey: "root",
            originThreadId: "origin",
          }),
      },
    );
    return { sql, store, access };
  });
it.effect(
  "retry preparation atomically fences predecessor and remains unable to claim before registration",
  () =>
    Effect.gen(function* () {
      const { sql, store } = yield* setup(() => Effect.succeed(proof()));
      const input = {
        id: record.id,
        bindingDigest: record.bindingDigest,
        commandKey: "retry-command",
      };
      const attempt = yield* store.retry(input);
      const replay = yield* store.retry(input);
      expect(replay).toEqual(attempt);
      expect(attempt.state).toBe("prepared");
      expect((yield* sql`SELECT * FROM jones_remote_admission_fences`).length).toBe(1);
      expect((yield* sql`SELECT * FROM jones_remote_admission_grants`).length).toBe(0);
      const child = {
        ...record,
        id: attempt.childAdmissionId,
        status: "approved" as const,
        commandId: null,
      };
      expect(yield* sql.withTransaction(store.guardChildInTransaction(child))).toBe(false);
      expect(
        (yield* store.retry({ ...input, commandKey: "different" }).pipe(Effect.result))._tag,
      ).toBe("Failure");
    }).pipe(Effect.provide(memory)),
);
it.effect("retrying a risky launch refuses a timed approval and leaves nothing behind", () =>
  Effect.gen(function* () {
    const { sql, store } = yield* setup(() => Effect.succeed(proof()));
    const evaluator = JSON.stringify({ verdict: "hold", category: "risky", reason: "Synthetic" });
    yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,binding_json,evaluator_json)
      VALUES(${record.id},${JSON.stringify({
        receiverEnvironmentId: "receiver",
        sessionId: "session",
        originEnvironmentId: "origin-environment",
        originThreadId: "origin",
        destinationThreadId: null,
        operation: "t3_thread_send",
        runtimeMode: "auto",
        interactionMode: "default",
      })},${evaluator})`;
    const input = { id: record.id, bindingDigest: record.bindingDigest, commandKey: "retry" };
    const refused = yield* store
      .retry({ ...input, grant: { durationSeconds: 86400 } })
      .pipe(Effect.flip);
    expect(refused).toMatchObject({ _tag: "ReceiverAccessGrantIneligible" });
    for (const table of ["attempts", "fences", "grants"])
      expect(yield* sql`SELECT * FROM ${sql(`jones_remote_admission_${table}`)}`).toEqual([]);
    const attempt = yield* store.retry(input);
    expect(
      yield* sql`SELECT evaluator_json FROM jones_remote_admission_extensions WHERE admission_id=${attempt.childAdmissionId}`,
    ).toEqual([{ evaluator_json: evaluator }]);
  }).pipe(Effect.provide(memory)),
);
it.effect(
  "positive evidence arriving after preparation closes the registered child without launch",
  () =>
    Effect.gen(function* () {
      let positive = false;
      const { sql, store } = yield* setup(() =>
        Effect.succeed(
          positive
            ? {
                ...proof(),
                hashed: {
                  ...proof().hashed,
                  creationProjectId: "project",
                  creation: {
                    commandId: ids.hashed,
                    threadId: ids.hashed,
                    commandType: "thread.create",
                    status: "accepted",
                  },
                },
              }
            : proof(),
        ),
      );
      const attempt = yield* store.retry({
        id: record.id,
        bindingDigest: record.bindingDigest,
        commandKey: "retry",
      });
      yield* sql`UPDATE jones_remote_admission_attempts SET state='origin_registered',observation_key='registered' WHERE attempt_id=${attempt.attemptId}`;
      positive = true;
      expect(
        yield* sql.withTransaction(
          store.guardChildInTransaction({
            ...record,
            id: attempt.childAdmissionId,
            status: "approved",
            commandId: null,
          }),
        ),
      ).toBe(false);
      expect(
        (yield* sql<{ state: string }>`SELECT state FROM jones_remote_admission_attempts`)[0]
          ?.state,
      ).toBe("refused");
    }).pipe(Effect.provide(memory)),
);
it.effect(
  "recheck crash rolls back evidence, notice and peer revision; replay appends once and preserves original result",
  () =>
    Effect.gen(function* () {
      const { sql, store } = yield* setup(() =>
        Effect.succeed({
          ...proof(),
          hashed: {
            ...proof().hashed,
            creationProjectId: "project",
            creation: {
              commandId: ids.hashed,
              threadId: ids.hashed,
              commandType: "thread.create",
              status: "accepted",
            },
          },
        }),
      );
      const before = yield* sql`SELECT * FROM jones_remote_admission_results`;
      const input = { id: record.id, bindingDigest: record.bindingDigest };
      yield* sql
        .withTransaction(store.recheck(input).pipe(Effect.andThen(Effect.fail("synthetic_crash"))))
        .pipe(Effect.result);
      expect(yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).toEqual([]);
      expect(yield* sql`SELECT * FROM jones_remote_admission_peer_revisions`).toEqual([]);
      const first = yield* store.recheck(input),
        second = yield* store.recheck(input);
      expect(first.diagnosis).toBeNull();
      expect(first.recoveredResult!.revision).toBe(1);
      expect(second.recoveredResult!.revision).toBe(first.recoveredResult!.revision);
      expect((yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).length).toBe(1);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(before);
    }).pipe(Effect.provide(memory)),
);

const created = (): LaunchEvidenceInput => ({
  ...proof(),
  hashed: {
    ...proof().hashed,
    creationProjectId: "project",
    creation: {
      commandId: ids.hashed,
      threadId: ids.hashed,
      commandType: "thread.create",
      status: "accepted",
    },
    shell: { id: ids.hashed, projectId: "project", deletedAt: null },
  },
});
const recheckInput = { id: record.id, bindingDigest: record.bindingDigest };
const count = (sql: SqlClient.SqlClient, table: string) =>
  sql<{ n: number }>`SELECT count(*) AS n FROM ${sql(table)}`.pipe(
    Effect.map((rows) => rows[0]!.n),
  );
const pendingGrant = (access: ReturnType<typeof makeReceiverAccess>, sql: SqlClient.SqlClient) =>
  sql.withTransaction(
    access.createGrantInTransaction({
      admissionId: record.id,
      binding: {
        receiverEnvironmentId: "receiver",
        sessionId: "session",
        originEnvironmentId: "origin-environment",
        originThreadId: "origin",
        destinationThreadId: null,
        operation: "t3_thread_send",
        runtimeMode: "approval-required",
        interactionMode: "plan",
      },
      durationSeconds: 86400,
      now,
    }),
  );
const grantRow = (sql: SqlClient.SqlClient) =>
  sql<{
    state: string;
    generation: number;
    destination_thread_id: string | null;
  }>`SELECT state,generation,destination_thread_id FROM jones_remote_admission_grants WHERE admission_id=${record.id}`.pipe(
    Effect.map((rows) => rows[0]),
  );

it.effect("inconclusive recheck explains itself and records nothing", () =>
  Effect.gen(function* () {
    let evidence: LaunchEvidenceInput = {
      ...created(),
      hashed: { ...created().hashed, claimMatches: false },
    };
    const { sql, store } = yield* setup(() => Effect.succeed(evidence));
    const watched = [
      "jones_remote_admission_recovered_results",
      "jones_remote_admission_recovered_notices",
      "jones_remote_admission_peer_revisions",
      "jones_remote_admission_changes",
    ];
    const before = yield* Effect.forEach(watched, (table) => count(sql, table));
    const contradicted = yield* store.recheck(recheckInput);
    expect(contradicted.recoveredResult).toBeNull();
    expect(contradicted.diagnosis).toMatchObject({
      reasonCode: "contradictory_evidence",
      observedAt: now,
    });
    expect(contradicted.diagnosis?.contradictions).toContain("invalid_receipt");
    evidence = { ...proof(), liveClaim: true };
    expect((yield* store.recheck(recheckInput)).diagnosis).toMatchObject({
      reasonCode: "claim_live",
      contradictions: [],
    });
    evidence = { ...proof(), readsComplete: false };
    expect((yield* store.recheck(recheckInput)).diagnosis).toMatchObject({
      reasonCode: "read_deferred",
    });
    // Nothing durable changes: no recovered row, notice, peer revision or review change.
    expect(yield* Effect.forEach(watched, (table) => count(sql, table))).toEqual(before);
  }).pipe(Effect.provide(memory)),
);

it.effect("an unauthorized recheck records the observed result but never activates a grant", () =>
  Effect.gen(function* () {
    let authorized = false;
    const { sql, store, access } = yield* setup(() => Effect.succeed(created()), {
      authorized: ({ threadId, runtimeMode, interactionMode }) =>
        threadId === null ||
        (threadId === ids.hashed &&
          runtimeMode === "approval-required" &&
          interactionMode === "plan" &&
          authorized),
    });
    yield* pendingGrant(access, sql);
    const first = yield* store.recheck(recheckInput);
    expect(first.diagnosis).toBeNull();
    expect(first.recoveredResult?.result).toMatchObject({
      outcome: "created",
      threadId: ids.hashed,
    });
    expect(yield* grantRow(sql)).toMatchObject({
      state: "pending",
      destination_thread_id: null,
      generation: 1,
    });
    expect(yield* count(sql, "jones_remote_admission_recovered_results")).toBe(1);
    // Replaying without authority still observes the same revision and stays inactive.
    const replay = yield* store.recheck(recheckInput);
    expect(replay.recoveredResult?.revision).toBe(first.recoveredResult?.revision);
    expect((yield* grantRow(sql))?.state).toBe("pending");
    // Once authority returns, the replay activates the grant exactly once.
    authorized = true;
    const activated = yield* store.recheck(recheckInput);
    expect(activated.recoveredResult?.revision).toBe(first.recoveredResult?.revision);
    expect(yield* grantRow(sql)).toMatchObject({
      state: "active",
      destination_thread_id: ids.hashed,
      generation: 1,
    });
    const changes = yield* count(sql, "jones_remote_admission_changes");
    yield* store.recheck(recheckInput);
    expect(yield* count(sql, "jones_remote_admission_changes")).toBe(changes);
    expect(yield* count(sql, "jones_remote_admission_recovered_results")).toBe(1);
    expect(yield* count(sql, "jones_remote_admission_recovered_notices")).toBe(1);
  }).pipe(Effect.provide(memory)),
);

it.effect("recheck records a deleted recovered destination without activating its grant", () =>
  Effect.gen(function* () {
    const proof = created();
    const { sql, store, access } = yield* setup(() =>
      Effect.succeed({
        ...proof,
        hashed: { ...proof.hashed, shell: { ...proof.hashed.shell!, deletedAt: now } },
      }),
    );
    yield* pendingGrant(access, sql);
    expect((yield* store.recheck(recheckInput)).recoveredResult?.result).toMatchObject({
      outcome: "created",
      threadId: ids.hashed,
      stages: { availability: "deleted" },
    });
    expect(yield* grantRow(sql)).toMatchObject({ state: "pending", destination_thread_id: null });
  }).pipe(Effect.provide(memory)),
);

it.effect.each(["original", "recovered"] as const)(
  "recheck retains accepted initial-message proof from the %s result after pruning",
  (source) =>
    Effect.gen(function* () {
      let evidence: LaunchEvidenceInput = {
        ...created(),
        initialMessageRequested: true,
        hashed: { ...created().hashed, creationCarriesInitialMessage: true },
      };
      const original = classifyLaunchEvidence(evidence).result;
      const { sql, store } = yield* setup(
        () => Effect.succeed(evidence),
        source === "original"
          ? { result: JSON.stringify({ ok: true, launchResult: original }) }
          : {},
      );
      if (source === "recovered") yield* store.recheck(recheckInput);
      evidence = {
        ...evidence,
        hashed: { ...evidence.hashed, creationCarriesInitialMessage: false },
      };
      if (source === "recovered") {
        const pruned = (yield* store.recheck(recheckInput)).recoveredResult;
        expect(pruned?.revision).toBe(1);
        expect(pruned?.result.stages.initialMessage).toBe("accepted");
      }
      evidence = {
        ...evidence,
        hashed: {
          ...evidence.hashed,
          shell: { ...evidence.hashed.shell!, deletedAt: now },
        },
      };
      expect((yield* store.recheck(recheckInput)).recoveredResult?.result).toMatchObject({
        outcome: "created",
        threadId: ids.hashed,
        stages: { initialMessage: "accepted", availability: "deleted" },
      });
      yield* store.recheck(recheckInput);
      expect(yield* count(sql, "jones_remote_admission_recovered_results")).toBe(
        source === "recovered" ? 2 : 1,
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("an authorized first recheck activates the pending grant with the recorded result", () =>
  Effect.gen(function* () {
    const { sql, store, access } = yield* setup(() => Effect.succeed(created()));
    yield* pendingGrant(access, sql);
    const first = yield* store.recheck(recheckInput);
    expect(first.recoveredResult?.revision).toBe(1);
    expect(yield* grantRow(sql)).toMatchObject({
      state: "active",
      destination_thread_id: ids.hashed,
    });
  }).pipe(Effect.provide(memory)),
);

it.effect("a recheck of a request that is not dispatched or not recheckable conflicts", () =>
  Effect.gen(function* () {
    const held = { ...record, status: "held" as const, commandId: null };
    const { store } = yield* setup(() => Effect.succeed(created()), { record: held });
    expect(yield* store.recheck(recheckInput).pipe(Effect.flip)).toMatchObject({
      _tag: "RecoveryConflict",
      reason: "state_changed",
    });
  }).pipe(Effect.provide(memory)),
);

const sendParams = { clientRequestId: "send-1", threadId: "target", message: "Synthetic work" };
const sendRecord: RemoteAdmissionRecord = {
  ...record,
  envelope: {
    ...record.envelope,
    operation: "t3_thread_send",
    payload: {
      params: sendParams,
      invocation: { environmentId: "receiver", requestNamespace: "client:session" },
    },
    target: {
      projectId: null,
      threadId: "target",
      runtimeMode: "auto",
      interactionMode: "default",
    },
  },
};
const sendCommandId = threadSendIdentity("client:session", "send-1").commandId;
const withSendExtension = (sql: SqlClient.SqlClient, outcome: string) =>
  sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome) VALUES(${record.id},${outcome})`;
const writeSendReceipt = (sql: SqlClient.SqlClient, status: string) =>
  sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,
    result_sequence,status,error,command_type) VALUES(${sendCommandId},'thread','target',${now},0,${status},NULL,'message.dispatch')`;

it.effect(
  "a send recheck stays inconclusive without its receipt, then settles from the receipt",
  () =>
    Effect.gen(function* () {
      const { sql, store } = yield* setup(
        () => Effect.die("send recheck reads no launch evidence"),
        {
          record: sendRecord,
        },
      );
      yield* withSendExtension(sql, "unknown");
      const results = yield* sql`SELECT * FROM jones_remote_admission_results`;
      const changes = yield* count(sql, "jones_remote_admission_changes");
      const open = yield* store.recheck(recheckInput);
      expect(open.recoveredResult).toBeNull();
      expect(open.diagnosis).toMatchObject({
        reasonCode: "orchestration_error",
        contradictions: [],
      });
      expect(
        (yield* sql<{ outcome: string }>`SELECT outcome FROM jones_remote_admission_extensions`)[0]
          ?.outcome,
      ).toBe("unknown");
      expect(yield* count(sql, "jones_remote_admission_changes")).toBe(changes);
      // The orchestrator's rejected receipt proves the wrapped error never delivered.
      yield* writeSendReceipt(sql, "rejected");
      const settled = yield* store.recheck(recheckInput);
      expect(settled).toEqual({ recoveredResult: null, diagnosis: null });
      expect(
        (yield* sql<{
          outcome: string;
          terminal_at: string | null;
        }>`SELECT outcome,terminal_at FROM jones_remote_admission_extensions`)[0],
      ).toMatchObject({ outcome: "failure", terminal_at: expect.any(String) });
      expect(yield* count(sql, "jones_remote_admission_changes")).toBe(changes + 1);
      // Stored handler result and peer notices are never rewritten.
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(results);
      expect(yield* count(sql, "jones_remote_admission_recovered_notices")).toBe(0);
      // Once settled there is nothing left to recheck.
      expect(yield* store.recheck(recheckInput).pipe(Effect.flip)).toMatchObject({
        _tag: "RecoveryConflict",
        reason: "state_changed",
      });
    }).pipe(Effect.provide(memory)),
);

it.effect("a send recheck requires digest-bound acceptance after a handler error", () =>
  Effect.gen(function* () {
    const { sql, store } = yield* setup(() => Effect.die("unused"), { record: sendRecord });
    yield* withSendExtension(sql, "unknown");
    yield* writeSendReceipt(sql, "accepted");
    expect((yield* store.recheck(recheckInput)).diagnosis?.reasonCode).toBe("orchestration_error");
    yield* writeAcceptedSendReceipt(sql, "client:session", sendParams);
    expect(yield* store.recheck(recheckInput)).toEqual({ recoveredResult: null, diagnosis: null });
    expect(
      (yield* sql<{ outcome: string }>`SELECT outcome FROM jones_remote_admission_extensions`)[0]
        ?.outcome,
    ).toBe("success");
  }).pipe(Effect.provide(memory)),
);

it.effect("a send recheck never touches an already classified outcome", () =>
  Effect.gen(function* () {
    const { sql, store } = yield* setup(() => Effect.die("unused"), { record: sendRecord });
    yield* withSendExtension(sql, "success");
    yield* writeSendReceipt(sql, "rejected");
    expect(yield* store.recheck(recheckInput).pipe(Effect.flip)).toMatchObject({
      _tag: "RecoveryConflict",
      reason: "state_changed",
    });
    expect(
      (yield* sql<{ outcome: string }>`SELECT outcome FROM jones_remote_admission_extensions`)[0]
        ?.outcome,
    ).toBe("success");
  }).pipe(Effect.provide(memory)),
);
