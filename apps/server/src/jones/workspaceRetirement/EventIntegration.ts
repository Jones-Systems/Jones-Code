import { WorkspaceRetirementOutcome } from "@t3tools/contracts/jones/workspaceRetirement";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Registration claims use the same per-acquisition native nonce as ordinary workspace duties.
import * as NodeCrypto from "node:crypto";
import {
  DutyHolderJson,
  DutyIdentityJson,
  NativeDutyOwnerJson,
  QueuedHolderJson,
  SettlementHolderJson,
} from "./DurableCodecs.ts";
import type { RecordedEvent } from "../../orchestration-v2/RecordedTypes.ts";
import type { UnsequencedProjectEvent } from "../../persistence/OrchestrationEventStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { nativePid } from "./Reservation.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { assertWritable, RetirementError, settlementClaimId, Receipts, layer } from "./Receipts.ts";
import { dutyIdentity } from "./DutyIdentity.ts";
import { unresolvedOwner } from "./NativeDutyOwner.ts";
import { parentOwnsWorktree, settleScriptNotApplicable } from "./SharedParentWorktree.ts";

// Called within EventSink's transaction, before projections change. Read-only native
// binding performs no optional enrichment and acquires no common-store writer lock.
const compiledMain3acaCodec36 = Schema.encodeEffect(DutyIdentityJson);
const encodeSettlementHolder = Schema.encodeEffect(SettlementHolderJson);
const encodeNativeDutyOwner = Schema.encodeEffect(NativeDutyOwnerJson);

const compiledMain3acaCodec35 = Schema.encodeEffect(QueuedHolderJson);

const encodeRegistration = Schema.encodeEffect(DutyHolderJson);
const encodeOutcome = Schema.encodeEffect(Schema.fromJsonString(WorkspaceRetirementOutcome));

// Settings owns a separate writer lock and can itself enter SQLite. Do not
// hold a SQL transaction while waiting for that lock. Claim each new binding
// first, then keep it until the project projection commits or the write fails.
export const withProjectRegistration = Effect.fn("WorkspaceRetirement.withProjectRegistration")(
  function* <A, E>(
    sql: SqlClient.SqlClient,
    event: UnsequencedProjectEvent,
    write: Effect.Effect<A, E>,
  ) {
    if (event.type === "project.deleted") return yield* write;
    const paths = new Set((event.payload.trackedFolders ?? []).map((folder) => folder.path));
    if (event.payload.workspaceRoot !== undefined) paths.add(event.payload.workspaceRoot);
    if (!paths.size || !(yield* makeJonesTablePresence(sql)("jones_workspace_retirement_state")))
      return yield* write;
    const store = yield* Receipts.pipe(
      Effect.provide(layer),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const kind = "project-registration";
    const owner = event.payload.projectId;
    for (const worktree of paths) {
      const id = NodeCrypto.randomUUID();
      const holder = yield* encodeRegistration({ serverPid: nativePid, nonce: id, kind, owner });
      yield* Effect.acquireRelease(store.claim({ id, worktree, kind, owner, holder }), () =>
        store.releaseClaim(id).pipe(Effect.orDie),
      );
    }
    return yield* write;
  },
  Effect.scoped,
);

export const events = Effect.fn("WorkspaceRetirement.admitRecordedEvents")(function* (
  sql: SqlClient.SqlClient,
  values: readonly RecordedEvent[],
) {
  const batchPaths = new Map<string, string | null>();
  for (const event of values) {
    if (
      !event.type.startsWith("thread.") &&
      event.type !== "run.created" &&
      event.type !== "run.updated"
    )
      continue;
    const payload = event.payload;
    const nextPath = "worktreePath" in payload ? payload.worktreePath : undefined;
    let prior: { worktreePath: string | null } | null = null;
    if (event.type !== "thread.created") {
      if (batchPaths.has(event.threadId)) prior = { worktreePath: batchPaths.get(event.threadId)! };
      else {
        // Read only the binding inside this same transaction. Do not enter a
        // projection lookup/lineage barrier before the event's actual owner does.
        const rows = yield* sql<{
          worktreePath: string | null;
        }>`SELECT json_extract(payload_json,'$.worktreePath') AS worktreePath FROM orchestration_v2_projection_threads WHERE thread_id=${event.threadId}`;
        prior = rows[0] ?? null;
      }
    }
    const paths = [
      ...new Set([prior?.worktreePath, nextPath].filter((p): p is string => typeof p === "string")),
    ];
    // Binding changes, queue delivery, restore and owner metadata writes all conflict in this same transaction.
    for (const worktree of paths) yield* assertWritable(sql, worktree);
    if (event.type === "thread.created" || Object.hasOwn(payload, "worktreePath"))
      batchPaths.set(event.threadId, nextPath ?? null);
    if (
      event.type === "thread.unsettled" ||
      event.type === "thread.settled" ||
      event.type === "thread.deleted"
    ) {
      // Only never-issued work is cancelled here. Issued scripts keep their actual claims.
      yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(event.occurredAt)} WHERE released_at IS NULL AND claim_id IN
        (SELECT 'settlement-intent:'||event_id FROM jones_workspace_retirement_intents WHERE thread_id=${event.threadId} AND event_id!=${event.id} AND script_state='pending')`;
      yield* sql`UPDATE jones_workspace_retirement_intents SET script_state='cancelled',script_completed_at=${DateTime.formatIso(event.occurredAt)} WHERE thread_id=${event.threadId} AND event_id!=${event.id} AND script_state='pending'`;
    }
    if (event.type === "thread.settled" && prior?.worktreePath) {
      if (event.payload.settledAt === null)
        return yield* new RetirementError({
          reason: "settlement_time_missing",
          target: prior.worktreePath,
        });
      const parentThreadId = event.payload.lineage.parentThreadId;
      if (parentThreadId !== null) {
        const [parent] = yield* sql<{
          worktreePath: string | null;
          deletedAt: string | null;
        }>`SELECT json_extract(payload_json,'$.worktreePath') AS worktreePath,json_extract(payload_json,'$.deletedAt') AS deletedAt FROM orchestration_v2_projection_threads WHERE thread_id=${parentThreadId}`;
        const current =
          parent && batchPaths.has(parentThreadId)
            ? { ...parent, worktreePath: batchPaths.get(parentThreadId)! }
            : (parent ?? null);
        if (parentOwnsWorktree(current, prior.worktreePath)) {
          // Born closed: no script can be issued, so there is no duty to claim or recover.
          const outcome = yield* encodeOutcome(
            settleScriptNotApplicable({
              eventId: event.id,
              threadId: event.threadId,
              parentThreadId,
              worktree: prior.worktreePath,
            }),
          );
          yield* sql`INSERT INTO jones_workspace_retirement_intents (event_id,thread_id,worktree,settled_at,script_state,script_completed_at,outcome_json) VALUES (${event.id},${event.threadId},${prior.worktreePath},${DateTime.formatIso(event.payload.settledAt)},'cancelled',${DateTime.formatIso(event.occurredAt)},${outcome}) ON CONFLICT(event_id) DO NOTHING`;
          continue;
        }
      }
      const inserted =
        yield* sql`INSERT INTO jones_workspace_retirement_intents (event_id,thread_id,worktree,settled_at) VALUES (${event.id},${event.threadId},${prior.worktreePath},${DateTime.formatIso(event.payload.settledAt)}) ON CONFLICT(event_id) DO NOTHING RETURNING event_id`;
      if (inserted.length) {
        // A real preservation duty binds restart recovery to this event's native incarnation.
        const identity = yield* Effect.promise(() => dutyIdentity(prior.worktreePath!));
        const claim = settlementClaimId(event.id);
        const holder = yield* encodeSettlementHolder({
          eventId: event.id,
          projectId: event.payload.projectId,
          branch: event.payload.branch,
        });
        yield* sql`INSERT INTO jones_workspace_duty_claims VALUES (${claim},${prior.worktreePath},${identity.status === "bound" ? identity.incarnation : null},'settlement-intent',${event.threadId},${holder},${DateTime.formatIso(event.occurredAt)},NULL)`;
        yield* sql`INSERT INTO jones_workspace_duty_identity VALUES (${claim},${yield* compiledMain3acaCodec36(identity)},${yield* encodeNativeDutyOwner(unresolvedOwner("settlement_not_issued"))})`;
      }
    }
    if (event.type === "run.created" && prior?.worktreePath) {
      const worktree = prior.worktreePath;
      const identity = yield* Effect.promise(() => dutyIdentity(worktree));
      const claim = `queued-turn:${event.payload.id}`;
      yield* sql`INSERT INTO jones_workspace_duty_claims VALUES (${claim},${prior.worktreePath},${identity.status === "bound" ? identity.incarnation : null},'queued-turn',${event.threadId},${yield* compiledMain3acaCodec35({ runId: event.payload.id, threadId: event.threadId })},${DateTime.formatIso(event.occurredAt)},NULL) ON CONFLICT(claim_id) DO NOTHING`;
      yield* sql`INSERT INTO jones_workspace_duty_identity VALUES (${claim},${yield* compiledMain3acaCodec36(identity)},NULL) ON CONFLICT(claim_id) DO NOTHING`;
    }
    if (
      event.type === "run.updated" &&
      ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(
        event.payload.status,
      )
    )
      yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(event.occurredAt)} WHERE claim_id=${`queued-turn:${event.payload.id}`} AND released_at IS NULL`;
  }
});
