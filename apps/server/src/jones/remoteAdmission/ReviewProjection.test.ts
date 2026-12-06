import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { RemoteAdmissionReviewItem } from "@t3tools/contracts/jones/remoteAdmissionReview";
import admissionMigration from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import reviewMigration from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import * as Admission from "./RemoteAdmission.ts";

const memory = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* admissionMigration;
    yield* reviewMigration;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const layer = Admission.layerWithEvaluator(() => Effect.die("policy disabled")).pipe(
  Layer.provideMerge(memory),
);

it.effect(
  "450 held requests page completely at 50/100 with exact counts, off-page lookup and revision boundaries",
  () =>
    Effect.gen(function* () {
      const service = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      const seed = yield* service.request({
        idempotencyKey: "seed",
        envelope: {
          identity: { clientId: "client", linkId: null },
          operation: "t3_thread_send",
          payload: { text: "synthetic" },
          target: {
            projectId: null,
            threadId: "target",
            runtimeMode: "full-access",
            interactionMode: "default",
          },
          receiverPolicy: { enabled: false, revision: "p", modelSelection: null },
        },
      });
      yield* sql`UPDATE jones_remote_admissions SET status='held' WHERE id=${seed.id}`;
      for (let i = 1; i < 450; i++) {
        yield* sql`INSERT INTO jones_remote_admissions(id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,created_at,updated_at)
      SELECT ${`r-${String(i).padStart(3, "0")}`},client_id,${`key-${i}`},request_digest,binding_digest,envelope_json,'held',created_at,updated_at
      FROM jones_remote_admissions WHERE id=${seed.id}`;
      }
      const protocol = yield* service.request({
        idempotencyKey: "protocol",
        envelope: { ...seed.envelope, operation: "t3_remote_admission_capabilities_register" },
      });
      yield* sql`UPDATE jones_remote_admissions SET status='held' WHERE id=${protocol.id}`;
      for (let i = 0; i < 210; i++) {
        yield* sql`INSERT INTO jones_remote_admissions(id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,created_at,updated_at)
        SELECT ${`r-${String(i).padStart(3, "0")}-protocol`},client_id,${`protocol-${i}`},request_digest,binding_digest,envelope_json,'held',
          (SELECT created_at FROM jones_remote_admissions WHERE id=${seed.id}),updated_at
        FROM jones_remote_admissions WHERE id=${protocol.id}`;
      }
      expect(yield* service.listPending()).toHaveLength(200);
      expect((yield* service.listPending()).map((record) => record.envelope.operation)).toEqual(
        Array.from({ length: 200 }, () => "t3_thread_send"),
      );
      expect((yield* service.get(protocol.id))?.envelope.operation).toBe(
        "t3_remote_admission_capabilities_register",
      );
      const projectItem = (id: string) =>
        Effect.gen(function* () {
          const record = yield* service.get(id).pipe(Effect.orDie);
          if (!record) return yield* Effect.die("missing seeded record");
          return {
            record,
            extension: {
              grantable: false,
              grantUnavailableReason: "synthetic",
              grant: null,
              evaluator: null,
              blocked: null,
              accessBasis: null,
              attemptId: null,
              result: null,
              recoveredResult: null,
              originNotifiedAt: null,
              retryEligible: false,
              recheckEligible: false,
            },
          } satisfies RemoteAdmissionReviewItem;
        });
      const input = {
        view: "current" as const,
        authorizationScope: "owner",
        now: "2026-11-16T00:00:00.000Z",
        validLeaseIds: () => Effect.succeed([] as string[]),
        liveDestinations: () => Effect.succeed([] as string[]),
        projectItem,
      };
      for (const limit of [50, 100]) {
        const seen = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = yield* service.review.page({
            ...input,
            limit,
            ...(cursor ? { cursor } : {}),
          });
          expect(page.counts.currentHeldAdmissions).toBe(450);
          expect(page.counts.heldAdmissions).toBe(450);
          for (const item of page.items) {
            expect(seen.has(item.record.id)).toBe(false);
            seen.add(item.record.id);
          }
          cursor = page.nextCursor ?? undefined;
          pages++;
        } while (cursor);
        expect(seen.size).toBe(450);
        expect(pages).toBe(limit === 50 ? 9 : 5);
      }
      expect((yield* service.get("r-001"))?.status).toBe("held");
      yield* sql`UPDATE jones_remote_admissions SET status='cancelled' WHERE id IN (${protocol.id}, 'r-001')`;
      const done = yield* service.review.page({ ...input, view: "done" });
      expect(done.retainedRecordCount).toBe(1);
      expect(done.items.map((item) => item.record.id)).toEqual(["r-001"]);
      yield* sql`UPDATE jones_remote_admissions SET status='dispatched',command_id='failed-command' WHERE id='r-001'`;
      yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome) VALUES('r-001','failure')`;
      const page = yield* service.review.page(input);
      expect(page.counts.currentHeldAdmissions).toBe(449);
      expect(page.counts.failedAdmissions).toBe(1);
      // A failed dispatch has a final answer, so it lives in Done and no longer in Current.
      expect(page.retainedRecordCount).toBe(449);
      expect(page.items.map((item) => item.record.id)).not.toContain("r-001");
      expect(page.nextCursor).not.toBeNull();
      expect(
        (yield* service.review
          .page({ ...input, authorizationScope: "other", cursor: page.nextCursor! })
          .pipe(Effect.flip))._tag,
      ).toBe("ReviewHistoryUnavailable");
      yield* sql.withTransaction(service.access.bumpInTransaction("admission", seed.id, input.now));
      expect(
        (yield* service.review.page({ ...input, cursor: page.nextCursor! }).pipe(Effect.flip))._tag,
      ).toBe("ReviewHistoryUnavailable");
      yield* sql`UPDATE jones_remote_admissions SET status='denied' WHERE status='held'`;
      const emptied = yield* service.review.page(input);
      expect(emptied.counts.currentHeldAdmissions).toBe(0);
      expect(emptied.retainedRecordCount).toBe(0);
      expect(emptied.items).toEqual([]);
      const finished = yield* service.review.page({ ...input, view: "done", limit: 100 });
      expect(finished.retainedRecordCount).toBe(450);
      expect(finished.counts.failedAdmissions).toBe(1);
      const doneIds = new Set<string>();
      let doneCursor: string | undefined;
      do {
        const doneTab = yield* service.review.page({
          ...input,
          view: "done",
          limit: 100,
          ...(doneCursor ? { cursor: doneCursor } : {}),
        });
        for (const item of doneTab.items) doneIds.add(item.record.id);
        doneCursor = doneTab.nextCursor ?? undefined;
      } while (doneCursor);
      expect(doneIds.size).toBe(450);
      expect(doneIds.has("r-001")).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect("every owner request lands in exactly one tab and the counts agree with the pages", () =>
  Effect.gen(function* () {
    const service = yield* Admission.RemoteAdmission;
    const sql = yield* SqlClient.SqlClient;
    const seed = yield* service.request({
      idempotencyKey: "seed",
      envelope: {
        identity: { clientId: "client", linkId: null },
        operation: "t3_thread_send",
        payload: { text: "synthetic" },
        target: {
          projectId: null,
          threadId: "target",
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        receiverPolicy: { enabled: false, revision: "p", modelSelection: null },
      },
    });
    type Tab = "current" | "blocked" | "inflight" | "unresolved" | "done";
    interface Row {
      readonly id: string;
      readonly status: string;
      readonly tab: Tab | null;
      readonly outcome?: "success" | "failure" | "unknown";
      readonly blocked?: true;
      readonly recovered?: string;
    }
    const rows: ReadonlyArray<Row> = [
      { id: "held", status: "held", tab: "current" },
      { id: "held-blocked", status: "held", tab: "blocked", blocked: true },
      { id: "passed", status: "passed", tab: "inflight" },
      { id: "approved", status: "approved", tab: "inflight" },
      { id: "dispatching", status: "dispatching", tab: "inflight" },
      { id: "dispatched-bare", status: "dispatched", tab: "unresolved" },
      { id: "dispatched-unknown", status: "dispatched", tab: "unresolved", outcome: "unknown" },
      {
        id: "dispatched-unknown-recovery-unknown",
        status: "dispatched",
        tab: "unresolved",
        outcome: "unknown",
        recovered: "unknown",
      },
      {
        id: "dispatched-unknown-created",
        status: "dispatched",
        tab: "done",
        outcome: "unknown",
        recovered: "created",
      },
      {
        id: "dispatched-unknown-refused",
        status: "dispatched",
        tab: "done",
        outcome: "unknown",
        recovered: "refused",
      },
      {
        id: "dispatched-unknown-not-created",
        status: "dispatched",
        tab: "done",
        outcome: "unknown",
        recovered: "not_created",
      },
      { id: "dispatched-success", status: "dispatched", tab: "done", outcome: "success" },
      { id: "dispatched-failure", status: "dispatched", tab: "done", outcome: "failure" },
      { id: "denied", status: "denied", tab: "done" },
      { id: "cancelled", status: "cancelled", tab: "done" },
      // Not yet decided: no tab, and no count.
      { id: "evaluating", status: "evaluating", tab: null },
    ];
    for (const row of rows) {
      const commandId = row.status === "dispatching" || row.status === "dispatched" ? row.id : null;
      yield* sql`INSERT INTO jones_remote_admissions(id,client_id,idempotency_key,request_digest,binding_digest,envelope_json,status,command_id,created_at,updated_at)
        SELECT ${row.id},client_id,${`key-${row.id}`},request_digest,binding_digest,envelope_json,${row.status},${commandId},created_at,updated_at
        FROM jones_remote_admissions WHERE id=${seed.id}`;
      if (row.outcome)
        yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome) VALUES(${row.id},${row.outcome})`;
      if (row.blocked)
        yield* sql`INSERT INTO jones_remote_admission_blocked_marks VALUES(${row.id},'scope','out_of_scope','2026-11-16T00:00:00.000Z')`;
      if (row.recovered)
        yield* sql`INSERT INTO jones_remote_admission_recovered_results VALUES(${row.id},1,${`digest-${row.id}`},
          ${JSON.stringify({ outcome: row.recovered })},'{}','2026-11-16T00:00:00.000Z')`;
    }
    // The seed request itself is still `evaluating`/held-less; move it out of every tab too.
    yield* sql`UPDATE jones_remote_admissions SET status='evaluating' WHERE id=${seed.id}`;
    const projectItem = (id: string) =>
      Effect.gen(function* () {
        const record = yield* service.get(id).pipe(Effect.orDie);
        if (!record) return yield* Effect.die("missing seeded record");
        return {
          record,
          extension: {
            grantable: false,
            grantUnavailableReason: "synthetic",
            grant: null,
            evaluator: null,
            blocked: null,
            accessBasis: null,
            attemptId: null,
            result: null,
            recoveredResult: null,
            originNotifiedAt: null,
            retryEligible: false,
            recheckEligible: false,
          },
        } satisfies RemoteAdmissionReviewItem;
      });
    const tabs: ReadonlyArray<Tab> = ["current", "blocked", "inflight", "unresolved", "done"];
    const seen = new Map<string, Tab>();
    for (const view of tabs) {
      const page = yield* service.review.page({
        view,
        authorizationScope: "owner",
        now: "2026-11-16T00:00:00.000Z",
        limit: 100,
        validLeaseIds: () => Effect.succeed([] as string[]),
        liveDestinations: () => Effect.succeed([] as string[]),
        projectItem,
      });
      const ids = page.items.map((item) => item.record.id);
      expect(page.retainedRecordCount).toBe(ids.length);
      for (const id of ids) {
        // A request shown in two tabs would be double counted and double actionable.
        expect(seen.has(id), `${id} appears in ${seen.get(id)} and ${view}`).toBe(false);
        seen.set(id, view);
      }
      if (view === "current") {
        expect(page.counts.currentHeldAdmissions).toBe(ids.length);
        expect(page.counts.failedAdmissions).toBe(1);
      }
      if (view === "blocked") expect(page.counts.blockedHeldAdmissions).toBe(ids.length);
      if (view === "inflight") expect(page.counts.inFlightAdmissions).toBe(ids.length);
      if (view === "unresolved") expect(page.counts.unresolvedAdmissions).toBe(ids.length);
    }
    expect(Object.fromEntries(seen)).toEqual(
      Object.fromEntries(rows.flatMap((row) => (row.tab ? [[row.id, row.tab]] : []))),
    );
  }).pipe(Effect.provide(layer)),
);
