import type { ReservationRecord } from "./Reservation.ts";
import {
  DutyIdentityJson,
  NativeDutyOwnerJson,
  RetirementReceiptJson,
  SettlementHolderJson,
} from "./DurableCodecs.ts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { incarnation, type Binding } from "./OutputAttestation.ts";
import type { QualificationResult } from "./Qualification.ts";
import type { SettlementScriptState } from "./SettlementAdmission.ts";
import { dependsOnCheckout, inside } from "./Filesystem.ts";
import { dutyIdentity, type DutyIdentity } from "./DutyIdentity.ts";
import { inProcessOwner, unresolvedOwner, type NativeDutyOwner } from "./NativeDutyOwner.ts";

// Internal observation scoped only to the executor's actual acquired reservation.
// Presence alone is never permission: readbacks compare current durable ownership.
export class RetirementReservationOwner extends Context.Reference<{
  readonly worktree: string;
  readonly record: ReservationRecord;
} | null>("t3/jones/workspaceRetirement/Receipts/RetirementReservationOwner", {
  defaultValue: () => null,
}) {}

export class RetirementError extends Schema.TaggedError<RetirementError>()("RetirementError", {
  reason: Schema.String,
  target: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Checkout retirement held (${this.reason}): ${this.target}.`;
  }
}
// Installed only around a recovery proposal; ordinary runtime callers retain their own guards.
export class SettlementRecoveryGuard extends Context.Reference<
  Effect.Effect<void, RetirementError>
>("jones/workspaceRetirement/SettlementRecoveryGuard", { defaultValue: () => Effect.void }) {}

// Existing agent intents share the owner_action cause with Settings. Their stable id is
// the durable distinction, including for receipts written before a server restart.
export const agentReceiptPrefix = "retirement:";

export interface RetirementReceipt {
  schema: "worktree-retirement/v1";
  id: string;
  cause: "settlement" | "sweep" | "deletion" | "owner_action";
  state: "intent" | "retired" | "not_retired" | "partial" | "unknown";
  binding: Binding;
  incarnation: string;
  qualification: QualificationResult;
  coverage: unknown;
  preservationRefs: { ref: string; head: string }[];
  journal: string;
  disposed: string[];
  reasons: string[];
  limits: readonly string[];
  removalDiagnostic?: string;
  bytes: { logical: number | null; allocated: number | null; statvfs_delta: number | null };
  /** Present once the owner's Retire committed preservable content to a preserve branch. */
  preserve?: RetirementPreserve;
}
export interface RetirementPreserve {
  /** Branch name without `refs/heads/`, for example `preserve/20261117/host/checkout`. */
  branch: string;
  /** The preserve commit; its parent is the checkout's HEAD. */
  sha: string;
  /** The remote pushed to, or null when the repository has no remote to push to. */
  remote: string | null;
  /** `remote_verified` once `ls-remote` read back `sha`; otherwise only the local branch holds it. */
  verification: "remote_verified" | "local_only";
  /** Paths no preserve commit may carry. Any entry holds the checkout. */
  excluded: { path: string; reason: string }[];
  /** Recreates the checkout at its old path from the preserve branch. */
  restore: string;
  /** Whether removal used its single `--force`, which runs only after the tree verified. */
  forced: boolean;
  /** After removal: the branch still names `sha` locally and, when it was pushed, on the remote. */
  readback?: { local: "verified" | "failed"; remote: "verified" | "failed" | "not_applicable" };
}
export interface SettlementIntent {
  event_id: string;
  thread_id: string;
  worktree: string;
  settled_at: string;
  script_state: SettlementScriptState;
  script_started_at: string | null;
  script_completed_at: string | null;
  script_exit_code: number | null;
}
export const settlementClaimId = (event: string) => `settlement-intent:${event}`;
export const TARGET_OBSERVATION_UNAVAILABLE = "target_observation_unavailable";
export interface RecoverableSettlement extends SettlementIntent {
  cursor: number;
  identity_json: string | null;
  native_owner_json: string | null;
  holder_json: string | null;
  needs_outcome: number | null;
  /** The recorded hold names host-wide process or service evidence. */
  awaits_host: number;
  thread_updated_at: string | null;
}
export interface JournalEntry {
  path: string;
  kind: "untracked" | "ignored";
  identity: string;
  state: "planned" | "invoking" | "completed" | "removed_with_checkout";
}
export interface InterruptedRetirement {
  // The receipts row state; only "intent" was left by an executor that never reached a terminal write.
  state: RetirementReceipt["state"];
  receipt: RetirementReceipt;
  journal: readonly Pick<JournalEntry, "path" | "kind" | "state">[];
}
const compiledMain3acaCodec1 = Schema.is(RetirementError);

const mapError = (target: string) =>
  Effect.mapError((cause: unknown) =>
    compiledMain3acaCodec1(cause)
      ? cause
      : new RetirementError({ reason: "storage_unavailable", target, cause }),
  );
export class Receipts extends Context.Service<
  Receipts,
  {
    readonly writable: (worktree: string) => Effect.Effect<void, RetirementError>;
    readonly claims: (worktree: string) => Effect.Effect<
      readonly {
        claim_id: string;
        kind: string;
        owner: string;
        incarnation_id: string | null;
        identity_json: string | null;
        native_owner_json: string | null;
      }[],
      RetirementError
    >;
    readonly claim: (input: {
      id: string;
      worktree: string;
      kind: string;
      owner: string;
      holder: string;
    }) => Effect.Effect<DutyIdentity, RetirementError>;
    readonly releaseClaim: (id: string) => Effect.Effect<void, RetirementError>;
    readonly bindNativeOwner: (
      id: string,
      holder: string,
      owner: NativeDutyOwner,
    ) => Effect.Effect<void, RetirementError>;
    readonly reconcileClaim: (
      id: string,
      holder: string,
      verifiedAbsent: boolean,
    ) => Effect.Effect<boolean, RetirementError>;
    readonly settlement: (
      thread: string,
      worktree: string,
      settledAt: string,
      alternateWorktree?: string,
    ) => Effect.Effect<SettlementIntent | null, RetirementError>;
    readonly startScript: (
      event: string,
      recovery?: boolean,
    ) => Effect.Effect<boolean, RetirementError>;
    readonly recoveryBatch: (
      after: number,
    ) => Effect.Effect<readonly RecoverableSettlement[], RetirementError>;
    readonly cancelAbsentScript: (
      event: string,
      holder: string,
    ) => Effect.Effect<boolean, RetirementError>;
    readonly cancelPendingScript: (
      event: string,
      guard?: Effect.Effect<void, RetirementError>,
      result?: unknown,
    ) => Effect.Effect<boolean, RetirementError>;
    readonly finishScript: (
      event: string,
      state: Exclude<SettlementScriptState, "pending" | "running">,
      exit: number | null,
    ) => Effect.Effect<void, RetirementError>;
    readonly outcome: (event: string, result: unknown) => Effect.Effect<void, RetirementError>;
    readonly recoveryOutcome: (
      event: string,
      state: SettlementScriptState,
      result: unknown,
      guard?: Effect.Effect<void, RetirementError>,
    ) => Effect.Effect<void, RetirementError>;
    readonly begin: (receipt: RetirementReceipt) => Effect.Effect<void, RetirementError>;
    readonly finish: (receipt: RetirementReceipt) => Effect.Effect<void, RetirementError>;
    readonly journal: (
      receipt: string,
      entries: readonly JournalEntry[],
    ) => Effect.Effect<void, RetirementError>;
    readonly completePath: (
      receipt: string,
      ordinal: number,
      state: JournalEntry["state"],
    ) => Effect.Effect<void, RetirementError>;
    readonly read: (receipt: string) => Effect.Effect<RetirementReceipt | null, RetirementError>;
    // The durable exclusion a crashed or restarted executor left behind, read for reconciliation.
    readonly interrupted: (
      worktree: string,
    ) => Effect.Effect<InterruptedRetirement | null, RetirementError>;
  }
>()("t3/jones/workspaceRetirement/Receipts") {}

const compiledMain3acaCodec8 = Schema.decodeEffect(RetirementReceiptJson);

const compiledMain3acaCodec7 = Schema.encodeEffect(RetirementReceiptJson);

const compiledMain3acaCodec6 = Schema.encodeEffect(RetirementReceiptJson);

const compiledMain3acaCodec5 = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const compiledMain3acaCodec4 = Schema.encodeEffect(NativeDutyOwnerJson);

const compiledMain3acaCodec3 = Schema.encodeEffect(NativeDutyOwnerJson);

const compiledMain3acaCodec2 = Schema.encodeEffect(DutyIdentityJson);
const decodeSettlementHolder = Schema.decodeEffect(SettlementHolderJson);
const decodeDutyIdentity = Schema.decodeEffect(DutyIdentityJson);
const encodeNativeDutyOwner = Schema.encodeEffect(NativeDutyOwnerJson);

const dependsOn = (target: string, roots: readonly string[]) =>
  Effect.tryPromise({
    try: () => dependsOnCheckout(target, roots),
    catch: (cause) => new RetirementError({ reason: "binding_changed", target, cause }),
  });

// Check both directions of admission inside the writer transaction. A new duty
// or binding can arrive by another spelling after the executor has begun.
export const assertWritable = Effect.fn("WorkspaceRetirement.writable")(function* (
  sql: SqlClient.SqlClient,
  paths: string | readonly string[],
) {
  const rows = yield* sql<{
    worktree: string;
    receipt_id: string;
    incarnation_id: string;
    receipt_json: string | null;
  }>`SELECT s.worktree,s.receipt_id,s.incarnation_id,r.receipt_json
    FROM jones_workspace_retirement_state s LEFT JOIN jones_workspace_retirement_receipts r
    ON r.receipt_id=s.receipt_id AND r.incarnation_id=s.incarnation_id AND r.worktree=s.worktree
    WHERE s.state='retiring'`;
  if (!rows.length) return;
  const reserved = rows.map((row) => row.worktree);
  // The checkout can disappear before its retiring row clears. Use the
  // original binding from this transaction, never a fresh Git lookup.
  for (const row of rows) {
    if (!row.receipt_id.startsWith(agentReceiptPrefix)) continue;
    const receipt =
      row.receipt_json === null ? null : yield* compiledMain3acaCodec8(row.receipt_json);
    if (
      !receipt ||
      receipt.id !== row.receipt_id ||
      receipt.binding.path !== row.worktree ||
      receipt.incarnation !== row.incarnation_id ||
      incarnation(receipt.binding) !== row.incarnation_id
    )
      return yield* new RetirementError({ reason: "binding_changed", target: row.worktree });
    reserved.push(receipt.binding.git_dir);
  }
  for (const target of typeof paths === "string" ? [paths] : paths) {
    if (yield* dependsOn(target, reserved))
      return yield* new RetirementError({ reason: "retiring", target });
  }
}, mapError("workspace"));

export const checkExactDuties = Effect.fn("WorkspaceRetirement.checkExactDuties")(function* (
  sql: SqlClient.SqlClient,
  bound: Binding,
) {
  const claims = yield* sql<{ worktree: string; identity_json: string | null }>`
    SELECT DISTINCT c.worktree,i.identity_json FROM jones_workspace_duty_claims c
    LEFT JOIN jones_workspace_duty_identity i ON i.claim_id=c.claim_id
    WHERE c.released_at IS NULL`;
  const roots = [bound.path, bound.git_dir];
  for (const claim of claims) {
    const identity =
      claim.identity_json === null ? null : yield* decodeDutyIdentity(claim.identity_json);
    // A missing or unbound admission has no evidence of where a former alias
    // pointed. Only its owner can release it, even if the spelling resolves now.
    if (
      identity?.status !== "bound" ||
      roots.some((root) => inside(identity.binding.path, root)) ||
      (identity.binding.dev === String(bound.dev) && identity.binding.ino === String(bound.ino)) ||
      (identity.binding.dev === String(bound.git_dir_dev) &&
        identity.binding.ino === String(bound.git_dir_ino)) ||
      (yield* dependsOn(claim.worktree, roots))
    )
      return yield* new RetirementError({ reason: "live_duty", target: bound.path });
  }
}, mapError("workspace"));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writable = (worktree: string) => assertWritable(sql, worktree);
  const claims = Effect.fn("WorkspaceRetirement.claims")(function* (worktree: string) {
    return yield* sql<{
      claim_id: string;
      kind: string;
      owner: string;
      incarnation_id: string | null;
      identity_json: string | null;
      native_owner_json: string | null;
    }>`SELECT c.claim_id,c.kind,c.owner,c.incarnation_id,i.identity_json,i.native_owner_json FROM jones_workspace_duty_claims c LEFT JOIN jones_workspace_duty_identity i ON i.claim_id=c.claim_id WHERE c.worktree=${worktree} AND c.released_at IS NULL`;
  }, mapError("workspace"));
  return Receipts.of({
    writable,
    claims,
    claim: Effect.fn("WorkspaceRetirement.claim")(function* (input) {
      const identity = yield* Effect.promise(() => dutyIdentity(input.worktree));
      const nativeOwner = ["session", "terminal"].includes(input.kind)
        ? unresolvedOwner(`${input.kind}_native_launch_capture_pending`)
        : yield* Effect.promise(() => inProcessOwner(input.id));
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* writable(input.worktree);
          const prior = yield* sql<{
            worktree: string;
            holder_json: string;
            released_at: string | null;
            incarnation_id: string | null;
          }>`SELECT worktree,holder_json,released_at,incarnation_id FROM jones_workspace_duty_claims WHERE claim_id=${input.id}`;
          if (prior[0]) {
            if (
              prior[0].worktree !== input.worktree ||
              prior[0].holder_json !== input.holder ||
              prior[0].released_at !== null ||
              prior[0].incarnation_id !==
                (identity.status === "bound" ? identity.incarnation : null)
            )
              return yield* new RetirementError({
                reason: "claim_identity_changed",
                target: input.worktree,
              });
            return;
          }
          yield* sql`INSERT INTO jones_workspace_duty_claims VALUES (${input.id},${input.worktree},${identity.status === "bound" ? identity.incarnation : null},${input.kind},${input.owner},${input.holder},${DateTime.formatIso(DateTime.nowUnsafe())},NULL)`;
          yield* sql`INSERT INTO jones_workspace_duty_identity VALUES (${input.id},${yield* compiledMain3acaCodec2(identity)},${yield* compiledMain3acaCodec3(nativeOwner)})`;
        }),
      );
      return identity;
    }, mapError("workspace")),
    bindNativeOwner: Effect.fn("WorkspaceRetirement.bindNativeOwner")(function* (
      id,
      holder,
      owner,
    ) {
      yield* sql`UPDATE jones_workspace_duty_identity SET native_owner_json=${yield* compiledMain3acaCodec4(owner)} WHERE claim_id=${id} AND EXISTS (SELECT 1 FROM jones_workspace_duty_claims c WHERE c.claim_id=${id} AND c.holder_json=${holder} AND c.released_at IS NULL)`;
    }, mapError("workspace")),
    releaseClaim: Effect.fn("WorkspaceRetirement.releaseClaim")(function* (id) {
      yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE claim_id=${id} AND released_at IS NULL`;
    }, mapError("workspace")),
    reconcileClaim: Effect.fn("WorkspaceRetirement.reconcileClaim")(function* (
      id,
      holder,
      verifiedAbsent,
    ) {
      if (!verifiedAbsent)
        return yield* new RetirementError({
          reason: "claim_holder_absence_unverified",
          target: id,
        });
      const released =
        yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE claim_id=${id} AND holder_json=${holder} AND released_at IS NULL RETURNING claim_id`;
      return released.length === 1;
    }, mapError("workspace")),
    settlement: Effect.fn("WorkspaceRetirement.settlement")(function* (
      thread,
      worktree,
      settledAt,
      alternateWorktree?: string,
    ) {
      const rows = yield* sql<SettlementIntent>`
        SELECT * FROM jones_workspace_retirement_intents
        WHERE thread_id=${thread} AND worktree IN (${worktree},${alternateWorktree ?? worktree})
          AND settled_at=${settledAt}
        ORDER BY rowid DESC LIMIT 1`;
      return rows[0] ?? null;
    }, mapError("workspace")),
    recoveryBatch: Effect.fn("WorkspaceRetirement.recoveryBatch")(function* (after) {
      // Older recovery passes persisted the observation detail itself as the outcome reason.
      return yield* sql<RecoverableSettlement>`WITH candidates AS (
        SELECT i.*,i.rowid AS cursor,d.identity_json,d.native_owner_json,c.holder_json,
          (i.outcome_json IS NULL OR (
            i.script_state='completed' AND json_extract(i.outcome_json,'$.state')='held'
            AND json_array_length(json_extract(i.outcome_json,'$.reasonCodes'))>0
            AND NOT EXISTS (SELECT 1 FROM json_each(i.outcome_json,'$.reasonCodes')
              WHERE value NOT IN (
                'observation_failed','consumer_evidence_unavailable','settlement_recovery_unavailable',
                'native_output_observation_unavailable',${TARGET_OBSERVATION_UNAVAILABLE},
                'settle_script_pending','settle_script_recovery_pending',
                'target_presence_unavailable','target_path_invalid','target_parent_unreadable',
                'project_repository_changed','project_root_changed','target_parent_changed'
              )))) AS needs_outcome,
          EXISTS (SELECT 1 FROM json_each(i.outcome_json,'$.reasonCodes') WHERE value='consumer_evidence_unavailable') AS awaits_host,
          t.updated_at AS thread_updated_at
        FROM jones_workspace_retirement_intents i
        LEFT JOIN jones_workspace_duty_claims c ON c.claim_id='settlement-intent:'||i.event_id AND c.worktree=i.worktree AND c.owner=i.thread_id AND c.kind='settlement-intent'
        LEFT JOIN jones_workspace_duty_identity d ON d.claim_id=c.claim_id
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=i.thread_id
        WHERE i.rowid>${after}
      )
      SELECT * FROM candidates
      WHERE script_state IN ('pending','running') OR needs_outcome
      ORDER BY cursor LIMIT 100`;
    }, mapError("workspace")),
    cancelAbsentScript: Effect.fn("WorkspaceRetirement.cancelAbsentScript")(function* (
      event,
      holder,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows =
            yield* sql`UPDATE jones_workspace_retirement_intents SET script_state='cancelled',script_completed_at=${DateTime.formatIso(DateTime.nowUnsafe())}
          WHERE event_id=${event} AND script_state='running' AND EXISTS
          (SELECT 1 FROM jones_workspace_duty_claims WHERE claim_id=${settlementClaimId(event)} AND holder_json=${holder} AND released_at IS NULL) RETURNING event_id`;
          if (!rows.length) return false;
          yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE claim_id=${settlementClaimId(event)} AND holder_json=${holder} AND released_at IS NULL`;
          return true;
        }),
      );
    }, mapError("workspace")),
    cancelPendingScript: Effect.fn("WorkspaceRetirement.cancelPendingScript")(function* (
      event,
      guard,
      result,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          if (guard) yield* guard;
          const rows =
            yield* sql`UPDATE jones_workspace_retirement_intents SET script_state='cancelled',script_completed_at=${DateTime.formatIso(DateTime.nowUnsafe())},outcome_json=CASE WHEN ${result === undefined ? 0 : 1} THEN ${yield* compiledMain3acaCodec5(result ?? null)} ELSE outcome_json END WHERE event_id=${event} AND script_state='pending' RETURNING event_id`;
          if (rows.length)
            yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE claim_id=${settlementClaimId(event)} AND released_at IS NULL`;
          return rows.length === 1;
        }),
      );
    }, mapError("workspace")),
    startScript: Effect.fn("WorkspaceRetirement.startScript")(function* (event, recovery = false) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            script_state: string;
            worktree: string;
            thread_id: string;
            settled_at: string;
            deleted: number;
          }>`SELECT i.script_state,i.worktree,i.thread_id,i.settled_at,EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id=i.thread_id
              AND json_extract(t.payload_json,'$.deletedAt') IS NOT NULL
          ) AS deleted FROM jones_workspace_retirement_intents i WHERE i.event_id=${event}`;
          const intent = rows[0];
          if (!intent)
            return yield* new RetirementError({
              reason: "settlement_intent_missing",
              target: event,
            });
          if (intent.script_state !== "pending" || intent.deleted === 1) return false;
          yield* writable(intent.worktree);
          const captured = yield* sql<{
            identity_json: string;
            holder_json: string;
          }>`SELECT i.identity_json,c.holder_json FROM jones_workspace_duty_identity i JOIN jones_workspace_duty_claims c ON c.claim_id=i.claim_id WHERE c.claim_id=${settlementClaimId(event)} AND c.released_at IS NULL`;
          if (recovery && !captured.length)
            return yield* new RetirementError({
              reason: "settlement_incarnation_unverified",
              target: intent.worktree,
            });
          if (captured[0]) {
            const holder = yield* decodeSettlementHolder(captured[0].holder_json);
            const currentThread =
              yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=${intent.thread_id}
              AND json_extract(payload_json,'$.settledOverride')='settled' AND json_extract(payload_json,'$.settledAt')=${intent.settled_at}
              AND json_extract(payload_json,'$.worktreePath')=${intent.worktree} AND json_extract(payload_json,'$.projectId')=${holder.projectId}
              AND json_extract(payload_json,'$.branch') IS ${holder.branch}`;
            if (holder.eventId !== event || !currentThread.length) return false;
            const prior = yield* decodeDutyIdentity(captured[0].identity_json);
            const current = yield* Effect.promise(() => dutyIdentity(intent.worktree));
            if (
              (recovery && (prior.status !== "bound" || current.status !== "bound")) ||
              (prior.status === "bound" &&
                current.status === "bound" &&
                prior.incarnation !== current.incarnation)
            )
              return yield* new RetirementError({
                reason: "settlement_incarnation_changed",
                target: intent.worktree,
              });
            const native = yield* Effect.promise(() => inProcessOwner(event));
            yield* sql`UPDATE jones_workspace_duty_identity SET native_owner_json=${yield* encodeNativeDutyOwner(native)} WHERE claim_id=${settlementClaimId(event)}`;
          }
          yield* sql`UPDATE jones_workspace_retirement_intents SET script_state='running',script_started_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE event_id=${event}`;
          return true;
        }),
      );
    }, mapError("workspace")),
    finishScript: Effect.fn("WorkspaceRetirement.finishScript")(function* (event, state, exit) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows =
            yield* sql`UPDATE jones_workspace_retirement_intents SET script_state=${state},script_exit_code=${exit},script_completed_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE event_id=${event} AND script_state='running' RETURNING event_id`;
          if (rows.length)
            yield* sql`UPDATE jones_workspace_duty_claims SET released_at=${DateTime.formatIso(DateTime.nowUnsafe())} WHERE claim_id=${settlementClaimId(event)} AND released_at IS NULL`;
        }),
      );
    }, mapError("workspace")),
    outcome: Effect.fn("WorkspaceRetirement.outcome")(function* (event, result) {
      const guard = yield* SettlementRecoveryGuard;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* guard;
          const outcome = yield* compiledMain3acaCodec5(result);
          yield* sql`UPDATE jones_workspace_retirement_intents SET outcome_json=${outcome} WHERE event_id=${event} AND outcome_json IS NOT ${outcome}`;
        }),
      );
    }, mapError("workspace")),
    recoveryOutcome: Effect.fn("WorkspaceRetirement.recoveryOutcome")(function* (
      event,
      state,
      result,
      guard,
    ) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (guard) yield* guard;
          const outcome = yield* compiledMain3acaCodec5(result);
          yield* sql`UPDATE jones_workspace_retirement_intents SET outcome_json=${outcome} WHERE event_id=${event} AND script_state=${state} AND outcome_json IS NOT ${outcome}`;
        }),
      );
    }, mapError("workspace")),
    begin: Effect.fn("WorkspaceRetirement.begin")(function* (receipt) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* writable(receipt.binding.path);
          if (receipt.id.startsWith(agentReceiptPrefix))
            yield* checkExactDuties(sql, receipt.binding);
          else {
            if ((yield* claims(receipt.binding.path)).length)
              return yield* new RetirementError({
                reason: "live_duty",
                target: receipt.binding.path,
              });
            // A combined settings/folder edit can register an alias or a
            // descendant. Protect it from every writer of the retiring row.
            const pending = yield* sql<{ worktree: string }>`
              SELECT DISTINCT worktree FROM jones_workspace_duty_claims
              WHERE kind='project-registration' AND released_at IS NULL`;
            for (const row of pending)
              if (yield* dependsOn(row.worktree, [receipt.binding.path]))
                return yield* new RetirementError({
                  reason: "live_duty",
                  target: receipt.binding.path,
                });
          }
          const previous = yield* sql<{
            incarnation_id: string;
            state: string;
          }>`SELECT incarnation_id,state FROM jones_workspace_retirement_state WHERE worktree=${receipt.binding.path}`;
          if (previous[0]?.incarnation_id === receipt.incarnation)
            return yield* new RetirementError({
              reason: "retired_incarnation_reused",
              target: receipt.binding.path,
            });
          yield* sql`INSERT INTO jones_workspace_retirement_state VALUES (${receipt.binding.path},${receipt.incarnation},'retiring',${receipt.id})
          ON CONFLICT(worktree) DO UPDATE SET incarnation_id=excluded.incarnation_id,state='retiring',receipt_id=excluded.receipt_id WHERE jones_workspace_retirement_state.state='retired'`;
          yield* sql`INSERT INTO jones_workspace_retirement_receipts VALUES (${receipt.id},${receipt.incarnation},${receipt.binding.path},'intent',${yield* compiledMain3acaCodec6(receipt)})`;
        }),
      );
    }, mapError("workspace")),
    finish: Effect.fn("WorkspaceRetirement.finish")(function* (receipt) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE jones_workspace_retirement_receipts SET state=${receipt.state},receipt_json=${yield* compiledMain3acaCodec7(receipt)} WHERE receipt_id=${receipt.id} AND (state='intent' OR state=${receipt.state})`;
          if (receipt.state === "retired") {
            yield* sql`UPDATE jones_workspace_retirement_state SET state='retired' WHERE receipt_id=${receipt.id} AND state='retiring'`;
            yield* sql`UPDATE jones_workspace_disposal_journal SET state='removed_with_checkout' WHERE receipt_id=${receipt.id} AND kind='ignored'`;
          } else if (receipt.state === "not_retired") {
            yield* sql`DELETE FROM jones_workspace_retirement_state WHERE receipt_id=${receipt.id} AND state='retiring'`;
          }
          // Partial/unknown effects keep the durable exclusion until explicit reconciliation.
        }),
      );
    }, mapError("workspace")),
    journal: Effect.fn("WorkspaceRetirement.journal")(function* (receipt, entries) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const [ordinal, entry] of entries.entries())
            yield* sql`INSERT INTO jones_workspace_disposal_journal VALUES (${receipt},${ordinal},${entry.path},${entry.kind},${entry.identity},'planned')`;
        }),
      );
    }, mapError("workspace")),
    completePath: Effect.fn("WorkspaceRetirement.completePath")(function* (
      receipt,
      ordinal,
      state,
    ) {
      yield* sql`UPDATE jones_workspace_disposal_journal SET state=${state} WHERE receipt_id=${receipt} AND ordinal=${ordinal}`;
    }, mapError("workspace")),
    read: Effect.fn("WorkspaceRetirement.read")(function* (id) {
      const rows = yield* sql<{
        receipt_json: string;
      }>`SELECT receipt_json FROM jones_workspace_retirement_receipts WHERE receipt_id=${id}`;
      return rows[0] ? yield* compiledMain3acaCodec8(rows[0].receipt_json) : null;
    }, mapError("workspace")),
    interrupted: Effect.fn("WorkspaceRetirement.interrupted")(function* (worktree) {
      const rows = yield* sql<{
        state: RetirementReceipt["state"];
        receipt_id: string;
        receipt_json: string;
      }>`SELECT r.state,r.receipt_id,r.receipt_json FROM jones_workspace_retirement_state s JOIN jones_workspace_retirement_receipts r ON r.receipt_id=s.receipt_id AND r.incarnation_id=s.incarnation_id WHERE s.worktree=${worktree} AND s.state='retiring'`;
      if (!rows[0]) return null;
      const receipt = yield* compiledMain3acaCodec8(rows[0].receipt_json);
      if (
        receipt.id !== rows[0].receipt_id ||
        receipt.state !== rows[0].state ||
        receipt.binding.path !== worktree ||
        receipt.journal !== receipt.id
      )
        return yield* new RetirementError({ reason: "receipt_mismatch", target: worktree });
      const journal = yield* sql<
        Pick<JournalEntry, "path" | "kind" | "state">
      >`SELECT path,kind,state FROM jones_workspace_disposal_journal WHERE receipt_id=${receipt.id} ORDER BY ordinal`;
      return { state: rows[0].state, receipt, journal };
    }, mapError("workspace")),
  });
});
export const layer = Layer.effect(Receipts, make);
