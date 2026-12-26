import { expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";
import { clientLaunchIds } from "../mcp/clientLaunch/ClientLaunchIdentity.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";
import { recoveryIdentities } from "./LaunchRecovery.ts";
import { recordedLaunchResult } from "./recordedResult.ts";
import { awaitDispatched, writeAcceptedSendReceipt } from "./receiver.testkit.ts";
import {
  p1Owner,
  p1Scope,
  p1Services,
  receiverP1Layer,
  writeP1Creation,
} from "./receiverP1.testkit.ts";

// Request status resolution through the real intake, review projection and recovery store:
// what a request settles to, which tab it lands in, and what a Recheck may and may not do.
const target = () => Effect.succeed({ receiverResolvedTarget: "synthetic" });
const scratch = { clientRequestId: "resolved-launch", scratch: true, message: "Synthetic work" };
const ids = recoveryIdentities("remote", scratch.clientRequestId);
const failWith = (code: OrchestratorMcpFailure["code"], message = "synthetic failure") =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));
const sendCommandId = (clientRequestId: string) =>
  threadSendIdentity(p1Scope.requestNamespace, clientRequestId).commandId;
const sendParams = (clientRequestId: string) => ({
  clientRequestId,
  threadId: "destination",
  message: "Synthetic message",
});
const writeSendReceipt = (sql: SqlClient.SqlClient, clientRequestId: string, status: string) =>
  sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,
    result_sequence,status,error,command_type) VALUES(${sendCommandId(clientRequestId)},'thread','destination',
    '2026-11-16T00:00:00.000Z',0,${status},NULL,'message.dispatch')`;
const outcomeOf = (sql: SqlClient.SqlClient, id: string) =>
  sql<{
    outcome: string | null;
    terminal_at: string | null;
  }>`SELECT outcome,terminal_at FROM jones_remote_admission_extensions WHERE admission_id=${id}`.pipe(
    Effect.map((rows) => rows[0]),
  );
const changeCount = (sql: SqlClient.SqlClient) =>
  sql<{ n: number }>`SELECT count(*) AS n FROM jones_remote_admission_changes`.pipe(
    Effect.map((rows) => rows[0]!.n),
  );

/** Holds a request, approves it as the owner and waits for its handler to finish. */
const approvedAndDispatched = (
  operation: string,
  params: Record<string, unknown>,
  scope = p1Scope,
) =>
  Effect.gen(function* () {
    const { intake, review } = yield* p1Services;
    const held = yield* intake.invoke(operation, params, scope).pipe(Effect.asVoid, Effect.flip);
    const { id, bindingDigest } = held.remoteAdmission!;
    yield* review.decide({ id, bindingDigest, decision: "approve" }, p1Owner);
    return { id, bindingDigest, record: yield* awaitDispatched(id) };
  });
const tabOf = (id: string) =>
  Effect.gen(function* () {
    const { review } = yield* p1Services;
    const found: string[] = [];
    for (const view of ["current", "blocked", "inflight", "unresolved", "done"] as const) {
      const page = yield* review.page({ view, limit: 100 }, p1Owner);
      if (page.items.some((item) => item.record.id === id)) found.push(view);
    }
    return found;
  });

it.effect("a launch whose handler created nothing settles as not_created and is Done at once", () =>
  Effect.gen(function* () {
    const { sql, intake, review } = yield* p1Services;
    let calls = 0;
    intake.register(
      "t3_thread_launch",
      () =>
        Effect.sync(() => {
          calls++;
          // A handler return value never proves creation; only the receiver's journal does.
          return { threadId: ids.hashed };
        }),
      target,
    );
    const { id } = yield* approvedAndDispatched("t3_thread_launch", scratch);
    expect(calls).toBe(1);
    expect(yield* recordedLaunchResult(sql, id)).toMatchObject({
      outcome: "not_created",
      reasonCode: "abandoned_claim_no_thread",
      threadId: null,
    });
    expect((yield* outcomeOf(sql, id))?.outcome).toBe("failure");
    const item = yield* review.item(id, p1Owner);
    expect(item.extension.result).toMatchObject({ outcome: "not_created" });
    expect(item.extension.dispatch).toBeUndefined();
    expect(item.extension.launchDiagnosis).toBeUndefined();
    expect(yield* tabOf(id)).toEqual(["done"]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an unlinked OAuth launch created under its ClientLaunch command stays unresolved", () =>
  Effect.gen(function* () {
    const { sql, intake } = yield* p1Services;
    const scope = {
      ...p1Scope,
      client: { sessionId: "remote", label: "Synthetic OAuth client", access: "full-access" },
    } satisfies typeof p1Scope;
    const request = {
      clientRequestId: "oauth-launch",
      projectId: "receiver-project",
      title: "Synthetic OAuth launch",
    };
    const { commandId, threadId } = clientLaunchIds(
      scope.requestNamespace,
      request.clientRequestId,
    );
    intake.register(
      "t3_thread_launch",
      () =>
        writeP1Creation(sql, commandId, request.projectId, { link: false }).pipe(
          Effect.as({ threadId }),
        ),
      target,
    );
    const { id } = yield* approvedAndDispatched("t3_thread_launch", request, scope);
    expect(yield* recordedLaunchResult(sql, id)).toMatchObject({
      outcome: "unknown",
      reasonCode: "read_deferred",
    });
    expect(yield* tabOf(id)).toEqual(["unresolved"]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

type SendCase = {
  readonly name: string;
  readonly outcome: "success" | "failure" | "unknown";
  readonly tab: "done" | "unresolved";
  readonly reasonCode: string;
  readonly handler: (
    sql: SqlClient.SqlClient,
    clientRequestId: string,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure, never>;
};
const sendCases: ReadonlyArray<SendCase> = [
  {
    name: "a delivered send",
    outcome: "success",
    tab: "done",
    reasonCode: "dispatched",
    handler: () => Effect.succeed({ delivered: true }),
  },
  {
    name: "a failure raised before any effect",
    outcome: "failure",
    tab: "done",
    reasonCode: "capability_denied",
    handler: () => failWith("capability_denied"),
  },
  {
    name: "an ambiguous orchestration error with no receipt",
    outcome: "unknown",
    tab: "unresolved",
    reasonCode: "orchestration_error",
    handler: () => failWith("orchestration_error"),
  },
  {
    name: "a waiting steer the orchestrator rejected, wrapped as an orchestration error",
    outcome: "failure",
    tab: "done",
    reasonCode: "orchestration_error",
    handler: (sql, clientRequestId) =>
      writeSendReceipt(sql, clientRequestId, "rejected").pipe(
        Effect.orDie,
        Effect.andThen(failWith("orchestration_error", "thread is waiting")),
      ),
  },
  {
    name: "an accepted send that failed afterwards",
    outcome: "success",
    tab: "done",
    reasonCode: "delivered_handler_error",
    handler: (sql, clientRequestId) =>
      writeSendReceipt(sql, clientRequestId, "accepted").pipe(
        Effect.andThen(
          writeAcceptedSendReceipt(sql, p1Scope.requestNamespace, sendParams(clientRequestId)),
        ),
        Effect.orDie,
        Effect.andThen(failWith("orchestration_error", "after delivery")),
      ),
  },
];
it.effect.each(sendCases)("live send outcome: $name is $outcome", (sendCase) =>
  Effect.gen(function* () {
    const { sql, intake, review } = yield* p1Services;
    const clientRequestId = "live-send";
    intake.register("t3_thread_send", () => sendCase.handler(sql, clientRequestId), target);
    const { id } = yield* approvedAndDispatched("t3_thread_send", sendParams(clientRequestId));
    expect((yield* outcomeOf(sql, id))?.outcome).toBe(sendCase.outcome);
    const item = yield* review.item(id, p1Owner);
    expect(item.extension.dispatch).toMatchObject({
      outcome: sendCase.outcome,
      reasonCode: sendCase.reasonCode,
    });
    // Only an unresolved send can be rechecked.
    expect(item.extension.recheckEligible).toBe(sendCase.outcome === "unknown");
    expect(yield* tabOf(id)).toEqual([sendCase.tab]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "startup reconciliation settles from receipts only, never re-runs a handler, and is idempotent",
  () =>
    Effect.gen(function* () {
      const { sql, intake } = yield* p1Services;
      let calls = 0;
      intake.register(
        "t3_thread_send",
        () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(failWith("orchestration_error"))),
        target,
      );
      const { id } = yield* approvedAndDispatched("t3_thread_send", sendParams("startup-send"));
      expect(calls).toBe(1);
      const stored = yield* sql`SELECT * FROM jones_remote_admission_results`;
      const revisions = yield* sql`SELECT * FROM jones_remote_admission_peer_revisions`;
      const before = yield* changeCount(sql);
      // No receipt: the ambiguous error stays unknown across restarts.
      yield* intake.resumeApproved();
      yield* intake.resumeApproved();
      expect(yield* outcomeOf(sql, id)).toEqual({
        outcome: "unknown",
        terminal_at: expect.any(String),
      });
      expect(yield* changeCount(sql)).toBe(before);
      // The orchestrator's receipt is later seen at startup and settles the outcome.
      yield* writeSendReceipt(sql, "startup-send", "rejected");
      yield* intake.resumeApproved();
      expect((yield* outcomeOf(sql, id))?.outcome).toBe("failure");
      expect(yield* changeCount(sql)).toBe(before + 1);
      yield* intake.resumeApproved();
      expect(yield* changeCount(sql)).toBe(before + 1);
      // The handler never ran again; the stored result, peer revision and notices are untouched.
      expect(calls).toBe(1);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(stored);
      expect(yield* sql`SELECT * FROM jones_remote_admission_peer_revisions`).toEqual(revisions);
      expect(yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).toEqual([]);
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("a stalled send leaves Inflight and only exact late evidence resolves it", () =>
  Effect.gen(function* () {
    const { sql, intake, review } = yield* p1Services;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const params = sendParams("stalled-send");
    let calls = 0;
    intake.register(
      "t3_thread_send",
      () =>
        Effect.gen(function* () {
          calls++;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return { delivered: true };
        }).pipe(Effect.uninterruptible),
      target,
    );
    const retry = intake.invoke("t3_thread_send", params, p1Scope).pipe(Effect.asVoid, Effect.flip);
    const { id, bindingDigest } = (yield* retry).remoteAdmission!;
    yield* review.decide({ id, bindingDigest, decision: "approve" }, p1Owner);
    yield* Effect.gen(function* () {
      yield* Deferred.await(started);
      yield* TestClock.adjust("59 seconds");
      expect(intake.isLiveClaim(id)).toBe(true);
      expect((yield* retry).remoteAdmission?.status).toBe("dispatching");
      yield* TestClock.adjust("1 second");
      expect(yield* awaitDispatched(id)).toMatchObject({
        status: "dispatched",
        commandId: `admission:${id}`,
        bindingDigest,
      });
      expect(intake.isLiveClaim(id)).toBe(false);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    expect(yield* tabOf(id)).toEqual(["unresolved"]);
    const unknown = yield* retry;
    expect(unknown.code).toBe("orchestration_error");
    expect(unknown.message).toContain("may or may not have taken effect");
    const changed = yield* intake
      .invoke("t3_thread_send", { ...params, message: "Different" }, p1Scope)
      .pipe(Effect.asVoid, Effect.flip);
    expect(changed.code).toBe("request_conflict");
    const stored = yield* sql`SELECT * FROM jones_remote_admission_results`;
    expect(stored).toHaveLength(1);
    yield* writeSendReceipt(sql, params.clientRequestId, "accepted");
    const recheck = review.recheck({ id, bindingDigest }, p1Owner);
    expect((yield* recheck).item.extension.dispatch?.outcome).toBe("unknown");
    yield* writeAcceptedSendReceipt(sql, p1Scope.requestNamespace, params);
    expect((yield* recheck).item.extension.dispatch?.outcome).toBe("success");
    expect(yield* tabOf(id)).toEqual(["done"]);
    expect(yield* retry).toEqual(unknown);
    expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(stored);
    expect(calls).toBe(1);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an interrupted send stays unknown at restart until its receipt proves otherwise", () =>
  Effect.gen(function* () {
    const { sql, intake } = yield* p1Services;
    let calls = 0;
    intake.register(
      "t3_thread_send",
      () =>
        Effect.sync(() => {
          calls++;
          return {};
        }),
      target,
    );
    const held = yield* intake
      .invoke("t3_thread_send", sendParams("interrupted-send"), p1Scope)
      .pipe(Effect.asVoid, Effect.flip);
    const id = held.remoteAdmission!.id;
    yield* sql`UPDATE jones_remote_admissions SET status='dispatching',command_id=${`admission:${id}`} WHERE id=${id}`;
    // A new process finds a claim it did not make and closes it without running the handler.
    yield* intake.resumeApproved();
    yield* awaitDispatched(id);
    expect(calls).toBe(0);
    expect((yield* outcomeOf(sql, id))?.outcome).toBe("unknown");
    yield* intake.resumeApproved();
    expect((yield* outcomeOf(sql, id))?.outcome).toBe("unknown");
    yield* writeSendReceipt(sql, "interrupted-send", "rejected");
    yield* intake.resumeApproved();
    expect((yield* outcomeOf(sql, id))?.outcome).toBe("failure");
    expect(calls).toBe(0);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("recheck of an unresolved send is a diagnosis, then settles from the receipt", () =>
  Effect.gen(function* () {
    const { sql, intake, review } = yield* p1Services;
    intake.register("t3_thread_send", () => failWith("orchestration_error"), target);
    const { id, bindingDigest } = yield* approvedAndDispatched(
      "t3_thread_send",
      sendParams("recheck-send"),
    );
    const before = yield* changeCount(sql);
    const open = yield* review.recheck({ id, bindingDigest }, p1Owner);
    expect(open.recoveredResult).toBeNull();
    expect(open.diagnosis).toMatchObject({ reasonCode: "orchestration_error", contradictions: [] });
    expect(open.item.extension.dispatch).toMatchObject({ outcome: "unknown" });
    expect(open.item.extension.recheckEligible).toBe(true);
    expect(yield* changeCount(sql)).toBe(before);
    yield* writeSendReceipt(sql, "recheck-send", "rejected");
    const settled = yield* review.recheck({ id, bindingDigest }, p1Owner);
    expect(settled.diagnosis).toBeUndefined();
    expect(settled.recoveredResult).toBeNull();
    expect(settled.item.extension.dispatch).toMatchObject({ outcome: "failure" });
    expect(settled.item.extension.recheckEligible).toBe(false);
    expect(yield* tabOf(id)).toEqual(["done"]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect.each(["startup", "recheck"] as const)(
  "%s settles historical successful sends that have no extension",
  (method) =>
    Effect.gen(function* () {
      const { sql, intake, review } = yield* p1Services;
      let calls = 0;
      intake.register("t3_thread_send", () => Effect.sync(() => ({ calls: ++calls })), target);
      const { id, bindingDigest } = yield* approvedAndDispatched(
        "t3_thread_send",
        sendParams("legacy-send"),
      );
      yield* sql`DELETE FROM jones_remote_admission_extensions WHERE admission_id=${id}`;
      yield* sql`UPDATE jones_remote_admission_results SET result_json='{"ok":true}' WHERE admission_id=${id}`;
      const saved = yield* sql`SELECT * FROM jones_remote_admission_results`;
      const revisions = yield* sql`SELECT * FROM jones_remote_admission_peer_revisions`;
      expect(yield* tabOf(id)).toEqual(["unresolved"]);
      expect((yield* review.item(id, p1Owner)).extension.recheckEligible).toBe(true);
      if (method === "startup") yield* intake.resumeApproved();
      else
        expect((yield* review.recheck({ id, bindingDigest }, p1Owner)).diagnosis).toBeUndefined();
      expect((yield* outcomeOf(sql, id))?.outcome).toBe("success");
      expect(yield* tabOf(id)).toEqual(["done"]);
      expect((yield* review.item(id, p1Owner)).extension.recheckEligible).toBe(false);
      expect(calls).toBe(1);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(saved);
      expect(yield* sql`SELECT * FROM jones_remote_admission_peer_revisions`).toEqual(revisions);
      expect(yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).toEqual([]);
    }).pipe(Effect.provide(receiverP1Layer)),
);

const interruptedLaunch = (params: Record<string, unknown> = scratch) =>
  Effect.gen(function* () {
    const { sql, intake } = yield* p1Services;
    intake.register(
      "t3_thread_launch",
      () => Effect.die("an interrupted launch must not run"),
      target,
    );
    const held = yield* intake
      .invoke("t3_thread_launch", params, p1Scope)
      .pipe(Effect.asVoid, Effect.flip);
    const { id, bindingDigest } = held.remoteAdmission!;
    yield* sql`UPDATE jones_remote_admissions SET status='dispatching',command_id=${`admission:${id}`} WHERE id=${id}`;
    yield* intake.resumeApproved();
    yield* awaitDispatched(id);
    return { id, bindingDigest };
  });

it.effect("a launch recheck that proves nothing was created records it and moves to Done", () =>
  Effect.gen(function* () {
    const { sql, review } = yield* p1Services;
    const { id, bindingDigest } = yield* interruptedLaunch();
    expect(yield* tabOf(id)).toEqual(["unresolved"]);
    const proved = yield* review.recheck({ id, bindingDigest }, p1Owner);
    expect(proved.diagnosis).toBeUndefined();
    expect(proved.recoveredResult?.result).toMatchObject({
      outcome: "not_created",
      reasonCode: "abandoned_claim_no_thread",
    });
    expect(proved.item.extension.launchDiagnosis).toBeUndefined();
    expect((yield* sql`SELECT * FROM jones_remote_admission_recovered_results`).length).toBe(1);
    expect(yield* tabOf(id)).toEqual(["done"]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an inconclusive launch recheck returns its diagnosis and records nothing", () =>
  Effect.gen(function* () {
    const { sql, review } = yield* p1Services;
    // Without a client request key the receiver cannot look up the creation at all.
    const { id, bindingDigest } = yield* interruptedLaunch({ scratch: true, message: "Unkeyed" });
    const watched = [
      "jones_remote_admission_recovered_results",
      "jones_remote_admission_recovered_notices",
      "jones_remote_admission_peer_revisions",
    ];
    const snapshot = Effect.forEach(watched, (table) => sql`SELECT * FROM ${sql(table)}`);
    const before = yield* snapshot;
    const changes = yield* changeCount(sql);
    const result = yield* review.recheck({ id, bindingDigest }, p1Owner);
    expect(result.recoveredResult).toBeNull();
    expect(result.diagnosis).toBeDefined();
    expect(result.diagnosis).toMatchObject({
      reasonCode: "unkeyed",
      contradictions: [],
      observedAt: expect.any(String),
    });
    // The item explains itself with the same diagnosis and still reports unknown.
    expect(result.item.extension.result).toMatchObject({ outcome: "unknown" });
    expect(result.item.extension.launchDiagnosis?.reasonCode).toBe(result.diagnosis?.reasonCode);
    expect(yield* snapshot).toEqual(before);
    expect(yield* changeCount(sql)).toBe(changes);
    expect(yield* tabOf(id)).toEqual(["unresolved"]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "a contradictory launch recheck names its contradictions until evidence is repaired",
  () =>
    Effect.gen(function* () {
      const { sql, review } = yield* p1Services;
      const { id, bindingDigest } = yield* interruptedLaunch();
      // An accepted creation stamped by another session cannot be attributed to this request.
      yield* writeP1Creation(sql, ids.hashed, "receiver-scratch-project", {
        birth: { linkOrigin: { sessionId: "intruder", label: "Synthetic peer" } },
      });
      const refused = yield* review.recheck({ id, bindingDigest }, p1Owner);
      expect(refused.recoveredResult).toBeNull();
      expect(refused.diagnosis?.contradictions).toContain("invalid_receipt");
      expect(refused.item.extension.launchDiagnosis?.contradictions).toContain("invalid_receipt");
      expect(yield* sql`SELECT * FROM jones_remote_admission_recovered_results`).toEqual([]);
      // Once the receiver's journal attributes the creation, the same recheck records it.
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.linkOrigin.sessionId','remote')`;
      const repaired = yield* review.recheck({ id, bindingDigest }, p1Owner);
      expect(repaired.diagnosis).toBeUndefined();
      expect(repaired.recoveredResult?.result).toMatchObject({
        outcome: "created",
        threadId: ids.hashed,
      });
      expect(repaired.item.extension.launchDiagnosis).toBeUndefined();
      expect(yield* tabOf(id)).toEqual(["done"]);
    }).pipe(Effect.provide(receiverP1Layer)),
);
