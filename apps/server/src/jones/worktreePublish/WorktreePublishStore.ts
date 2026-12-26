// oxlint-disable effecttsgo/node-builtin-import -- Generates random request and fence IDs.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WorktreePublishOwnerItem,
  WorktreePublishPreflight,
  WorktreePublishResult,
  WorktreeTakeoverFence,
  type WorktreePublishContent,
  type WorktreePublishDecision,
  type WorktreePublishIntent,
  type WorktreePublishPolicyMode,
  type WorktreePublishStatus,
  type WorktreeTakeoverFenceState,
} from "@t3tools/contracts/jones/worktreePublish";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const REQUESTS_TABLE = "jones_worktree_publish_requests";
const POLICY_TABLE = "jones_worktree_publish_policy";
const SETTINGS_TABLE = "jones_worktree_publish_settings";
const FENCES_TABLE = "jones_worktree_takeover_fences";

const stringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const projectIdArrayJson = Schema.fromJsonString(Schema.Array(ProjectId));
const preflightJson = Schema.fromJsonString(WorktreePublishPreflight);
// Kept beside the claimed preflight and read only by recovery; clients never see it.
const executionEvidence = {
  destinationFingerprint: Schema.optionalKey(Schema.String),
  sentSnapshot: Schema.optionalKey(Schema.NullOr(WorktreePublishResult)),
};
const executionEvidenceJson = Schema.fromJsonString(Schema.Struct(executionEvidence));
const claimedPreflightJson = Schema.fromJsonString(
  Schema.Struct({ ...WorktreePublishPreflight.fields, ...executionEvidence }),
);
const resultJson = Schema.fromJsonString(WorktreePublishResult);

const decodeStringArray = Schema.decodeUnknownSync(stringArrayJson);
const encodeStringArray = Schema.encodeSync(stringArrayJson);
const decodeProjectIds = Schema.decodeUnknownSync(projectIdArrayJson);
const encodeProjectIds = Schema.encodeSync(projectIdArrayJson);
const decodePreflight = Schema.decodeUnknownSync(preflightJson);
const encodePreflight = Schema.encodeSync(preflightJson);
const encodeClaimedPreflight = Schema.encodeSync(claimedPreflightJson);
const decodeExecutionEvidence = Schema.decodeUnknownSync(executionEvidenceJson);
const decodeResult = Schema.decodeUnknownSync(resultJson);
const encodeResult = Schema.encodeSync(resultJson);

interface RequestRow {
  readonly request_id: string;
  readonly session_id: string;
  readonly requester_label: string;
  readonly requester_environment_id: string | null;
  readonly requester_thread_id: string | null;
  readonly idempotency_key: string;
  readonly request_digest: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly checkout_id: string;
  readonly intent: WorktreePublishIntent;
  readonly content: WorktreePublishContent;
  readonly suggested_untracked_json: string;
  readonly reason: string;
  readonly status: WorktreePublishStatus;
  readonly revision: number;
  readonly decision: WorktreePublishDecision | null;
  readonly decided_by: "owner" | "policy" | null;
  readonly policy_revision: number | null;
  readonly preflight_json: string | null;
  readonly binding_digest: string | null;
  readonly approved_untracked_json: string;
  readonly result_json: string | null;
  readonly failure_code: string | null;
  readonly deny_reason: string | null;
  readonly stale_count: number;
  readonly scratch_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly expires_at: string;
  readonly terminal_at: string | null;
}

interface PolicyRow {
  readonly session_id: string;
  readonly label: string;
  readonly mode: WorktreePublishPolicyMode;
  readonly excluded_project_ids: string;
  readonly revision: number;
  readonly updated_at: string | null;
}

interface FenceRow {
  readonly fence_id: string;
  readonly request_id: string;
  readonly common_dir_digest: string;
  readonly project_id: string;
  readonly project_title: string;
  readonly branch_ref: string;
  readonly branch: string;
  readonly checkout_id: string;
  readonly holder_session_id: string;
  readonly holder_label: string;
  readonly state: WorktreeTakeoverFenceState;
  readonly generation: number;
  readonly handoff_sha: string | null;
  readonly release_sha: string | null;
  readonly residual_local_changes: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PreparingFenceInput {
  readonly commonDirDigest: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly branchRef: string;
  readonly branch: string;
  readonly checkoutId: string;
  readonly holderSessionId: AuthSessionId;
  readonly holderLabel: string;
  readonly residualLocalChanges: boolean;
}

/** The branch an execution publishes, keyed as takeover fences key it. */
export interface FencedBranchScope {
  readonly commonDirDigest: string;
  readonly branchRef: string;
}

export interface StoredWorktreePublishRequest {
  readonly item: WorktreePublishOwnerItem;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly policyRevision: number | null;
  readonly scratchPath: string | null;
  /** The repository an execution pushes to; null before one starts, and for older executions. */
  readonly destinationFingerprint: string | null;
  /**
   * The result of a snapshot push, saved right before it is sent. Null when nothing was sent yet;
   * undefined for an execution of an older server, which did not record it.
   */
  readonly sentSnapshot: WorktreePublishResult | null | undefined;
}

function rowToStored(row: RequestRow): StoredWorktreePublishRequest {
  const item: WorktreePublishOwnerItem = {
    requestId: row.request_id,
    sessionId: AuthSessionId.make(row.session_id),
    requesterLabel: row.requester_label,
    requesterEnvironmentId:
      row.requester_environment_id === null
        ? null
        : EnvironmentId.make(row.requester_environment_id),
    requesterThreadId:
      row.requester_thread_id === null ? null : ThreadId.make(row.requester_thread_id),
    threadId: ThreadId.make(row.thread_id),
    projectId: ProjectId.make(row.project_id),
    checkoutId: row.checkout_id,
    intent: row.intent,
    content: row.content,
    suggestedUntrackedPaths: decodeStringArray(row.suggested_untracked_json),
    reason: row.reason,
    status: row.status,
    revision: row.revision,
    decision: row.decision,
    decidedBy: row.decided_by,
    preflight: row.preflight_json === null ? null : decodePreflight(row.preflight_json),
    bindingDigest: row.binding_digest,
    approvedUntrackedPaths: decodeStringArray(row.approved_untracked_json),
    result: row.result_json === null ? null : decodeResult(row.result_json),
    failureCode: row.failure_code,
    denyReason: row.deny_reason,
    staleCount: row.stale_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    terminalAt: row.terminal_at,
  };
  const evidence = row.preflight_json === null ? {} : decodeExecutionEvidence(row.preflight_json);
  return {
    item,
    idempotencyKey: row.idempotency_key,
    requestDigest: row.request_digest,
    policyRevision: row.policy_revision,
    scratchPath: row.scratch_path,
    destinationFingerprint: evidence.destinationFingerprint ?? null,
    sentSnapshot: evidence.sentSnapshot,
  };
}

function rowToFence(row: FenceRow): WorktreeTakeoverFence {
  return {
    fenceId: row.fence_id,
    requestId: row.request_id,
    projectId: ProjectId.make(row.project_id),
    projectTitle: row.project_title,
    branchRef: row.branch_ref,
    branch: row.branch,
    checkoutId: row.checkout_id,
    holderSessionId: AuthSessionId.make(row.holder_session_id),
    holderLabel: row.holder_label,
    state: row.state,
    generation: row.generation,
    handoffSha: row.handoff_sha,
    releaseSha: row.release_sha,
    residualLocalChanges: row.residual_local_changes === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function makeWorktreePublishStore(sql: SqlClient.SqlClient) {
  const tableExists = makeJonesTablePresence(sql);
  let changeRevision = 1;
  const waiters = new Set<() => void>();

  const bumpChange = () => {
    changeRevision += 1;
    const pending = Array.from(waiters);
    waiters.clear();
    for (const wake of pending) {
      wake();
    }
  };

  const currentRevision = () => changeRevision;

  const waitForChange = (afterRevision: number, waitMs: number): Effect.Effect<void> => {
    if (changeRevision > afterRevision || waitMs <= 0) return Effect.void;
    const bounded = Math.min(25_000, Math.max(0, Math.floor(waitMs)));
    return Effect.callback<void>((resume) => {
      if (changeRevision > afterRevision) {
        resume(Effect.void);
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        waiters.delete(done);
        resume(Effect.void);
      };
      waiters.add(done);
      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          waiters.delete(done);
        }
      });
    }).pipe(Effect.timeoutOption(`${bounded} millis`), Effect.asVoid);
  };

  const activePeerPredicate = (now: string) =>
    sql`s.subject = 'mcp-client' AND s.method = 'bearer-access-token' AND s.revoked_at IS NULL AND s.expires_at > ${now}`;

  const ensureSettingsRow = Effect.fn("WorktreePublishStore.ensureSettingsRow")(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO jones_worktree_publish_settings (id, auto_publish_enabled, revision, updated_at)
      VALUES (1, 0, 0, ${now})
      ON CONFLICT(id) DO NOTHING
    `;
  });

  const getSettings = Effect.fn("WorktreePublishStore.getSettings")(function* () {
    if (!(yield* tableExists(SETTINGS_TABLE))) {
      return { autoPublishEnabled: false, revision: 0 };
    }
    yield* ensureSettingsRow();
    const [row] = yield* sql<{ auto_publish_enabled: number; revision: number }>`
      SELECT auto_publish_enabled, revision FROM jones_worktree_publish_settings WHERE id = 1
    `;
    return {
      autoPublishEnabled: row?.auto_publish_enabled === 1,
      revision: row?.revision ?? 0,
    };
  });

  const updateSettings = Effect.fn("WorktreePublishStore.updateSettings")(function* (input: {
    readonly autoPublishEnabled: boolean;
    readonly expectedRevision: number;
  }) {
    if (!(yield* tableExists(SETTINGS_TABLE))) return "unavailable" as const;
    yield* ensureSettingsRow();
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ revision: number }>`
      UPDATE jones_worktree_publish_settings
      SET auto_publish_enabled = ${input.autoPublishEnabled ? 1 : 0},
          revision = revision + 1,
          updated_at = ${now}
      WHERE id = 1 AND revision = ${input.expectedRevision}
      RETURNING revision
    `;
    if (row === undefined) return "conflict" as const;
    bumpChange();
    return "updated" as const;
  });

  const ensurePolicyRow = Effect.fn("WorktreePublishStore.ensurePolicyRow")(function* (
    sessionId: AuthSessionId,
  ) {
    if (!(yield* tableExists(POLICY_TABLE))) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO jones_worktree_publish_policy (session_id, mode, excluded_project_ids, revision, updated_at)
      VALUES (${sessionId}, 'ask_owner', '[]', 0, ${now})
      ON CONFLICT(session_id) DO NOTHING
    `;
  });

  const getLinkPolicy = Effect.fn("WorktreePublishStore.getLinkPolicy")(function* (
    sessionId: AuthSessionId,
  ) {
    if (!(yield* tableExists(POLICY_TABLE))) return null;
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<PolicyRow>`
      SELECT
        s.session_id,
        COALESCE(s.client_label, 'Linked environment') AS label,
        COALESCE(p.mode, 'ask_owner') AS mode,
        COALESCE(p.excluded_project_ids, '[]') AS excluded_project_ids,
        COALESCE(p.revision, 0) AS revision,
        p.updated_at
      FROM auth_sessions s
      LEFT JOIN jones_worktree_publish_policy p ON p.session_id = s.session_id
      WHERE s.session_id = ${sessionId} AND ${activePeerPredicate(now)}
    `;
    if (row === undefined) return null;
    return {
      sessionId: AuthSessionId.make(row.session_id),
      label: row.label,
      mode: row.mode,
      excludedProjectIds: decodeProjectIds(row.excluded_project_ids),
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  });

  const listLinkPolicies = Effect.fn("WorktreePublishStore.listLinkPolicies")(function* () {
    if (!(yield* tableExists(POLICY_TABLE))) return [];
    const now = DateTime.formatIso(yield* DateTime.now);
    const hasReadGrants = yield* tableExists("jones_peer_link_source_read_grants");
    const rows = hasReadGrants
      ? yield* sql<PolicyRow>`
          SELECT
            s.session_id,
            COALESCE(s.client_label, 'Linked environment') AS label,
            COALESCE(p.mode, 'ask_owner') AS mode,
            COALESCE(p.excluded_project_ids, '[]') AS excluded_project_ids,
            COALESCE(p.revision, 0) AS revision,
            p.updated_at
          FROM auth_sessions s
          LEFT JOIN jones_worktree_publish_policy p ON p.session_id = s.session_id
          WHERE ${activePeerPredicate(now)}
            AND (
              p.session_id IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM jones_peer_link_source_read_grants g WHERE g.session_id = s.session_id
              )
            )
          ORDER BY s.issued_at, s.session_id
        `
      : yield* sql<PolicyRow>`
          SELECT
            s.session_id,
            COALESCE(s.client_label, 'Linked environment') AS label,
            COALESCE(p.mode, 'ask_owner') AS mode,
            COALESCE(p.excluded_project_ids, '[]') AS excluded_project_ids,
            COALESCE(p.revision, 0) AS revision,
            p.updated_at
          FROM auth_sessions s
          JOIN jones_worktree_publish_policy p ON p.session_id = s.session_id
          WHERE ${activePeerPredicate(now)}
          ORDER BY s.issued_at, s.session_id
        `;
    return rows.map((row) => ({
      sessionId: AuthSessionId.make(row.session_id),
      label: row.label,
      mode: row.mode,
      excludedProjectIds: decodeProjectIds(row.excluded_project_ids),
      revision: row.revision,
      updatedAt: row.updated_at,
    }));
  });

  const updateLinkPolicy = Effect.fn("WorktreePublishStore.updateLinkPolicy")(function* (input: {
    readonly sessionId: AuthSessionId;
    readonly mode: WorktreePublishPolicyMode;
    readonly excludedProjectIds: readonly ProjectId[];
    readonly expectedRevision: number;
  }) {
    if (!(yield* tableExists(POLICY_TABLE))) return "unavailable" as const;
    const now = DateTime.formatIso(yield* DateTime.now);
    const [active] = yield* sql<{ session_id: string }>`
      SELECT s.session_id FROM auth_sessions s
      WHERE s.session_id = ${input.sessionId} AND ${activePeerPredicate(now)}
    `;
    if (active === undefined) return "inactive_link" as const;
    yield* ensurePolicyRow(input.sessionId);
    const encodedProjects = encodeProjectIds([...new Set(input.excludedProjectIds)]);
    const [row] = yield* sql<{ session_id: string }>`
      UPDATE jones_worktree_publish_policy
      SET mode = ${input.mode},
          excluded_project_ids = ${encodedProjects},
          revision = revision + 1,
          updated_at = ${now}
      WHERE session_id = ${input.sessionId} AND revision = ${input.expectedRevision}
      RETURNING session_id
    `;
    if (row === undefined) return "conflict" as const;
    bumpChange();
    return "updated" as const;
  }, sql.withTransaction);

  const expirePendingRequests = Effect.fn("WorktreePublishStore.expirePendingRequests")(
    function* () {
      if (!(yield* tableExists(REQUESTS_TABLE))) return 0;
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql<{ request_id: string }>`
      UPDATE jones_worktree_publish_requests
      SET status = 'expired',
          revision = revision + 1,
          updated_at = ${now},
          terminal_at = ${now}
      WHERE status = 'pending' AND expires_at <= ${now}
      RETURNING request_id
    `;
      if (rows.length > 0) bumpChange();
      return rows.length;
    },
  );

  const findByIdempotencyKey = Effect.fn("WorktreePublishStore.findByIdempotencyKey")(function* (
    sessionId: AuthSessionId,
    idempotencyKey: string,
  ) {
    if (!(yield* tableExists(REQUESTS_TABLE))) return null;
    const [row] = yield* sql<RequestRow>`
      SELECT * FROM jones_worktree_publish_requests
      WHERE session_id = ${sessionId} AND idempotency_key = ${idempotencyKey}
    `;
    return row === undefined ? null : rowToStored(row);
  });

  const findById = Effect.fn("WorktreePublishStore.findById")(function* (requestId: string) {
    if (!(yield* tableExists(REQUESTS_TABLE))) return null;
    const [row] = yield* sql<RequestRow>`
      SELECT * FROM jones_worktree_publish_requests WHERE request_id = ${requestId}
    `;
    return row === undefined ? null : rowToStored(row);
  });

  const countSessionRateLimits = Effect.fn("WorktreePublishStore.countSessionRateLimits")(
    function* (sessionId: AuthSessionId, checkoutId: string, intent: WorktreePublishIntent) {
      if (!(yield* tableExists(REQUESTS_TABLE))) {
        return { pendingForSession: 0, pendingForCheckoutIntent: 0, recentHourCount: 0 };
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const hourAgo = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60 * 60 * 1000));
      const [counts] = yield* sql<{
        pending_session: number;
        pending_checkout_intent: number;
        recent_hour: number;
      }>`
      SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_session,
        SUM(CASE WHEN status = 'pending' AND checkout_id = ${checkoutId} AND intent = ${intent} THEN 1 ELSE 0 END) AS pending_checkout_intent,
        SUM(CASE WHEN created_at >= ${hourAgo} THEN 1 ELSE 0 END) AS recent_hour
      FROM jones_worktree_publish_requests
      WHERE session_id = ${sessionId}
    `;
      return {
        pendingForSession: Number(counts?.pending_session ?? 0),
        pendingForCheckoutIntent: Number(counts?.pending_checkout_intent ?? 0),
        recentHourCount: Number(counts?.recent_hour ?? 0),
      };
    },
  );

  const insertRequest = Effect.fn("WorktreePublishStore.insertRequest")(function* (input: {
    readonly sessionId: AuthSessionId;
    readonly requesterLabel: string;
    readonly requesterEnvironmentId: EnvironmentId | null;
    readonly requesterThreadId: ThreadId | null;
    readonly idempotencyKey: string;
    readonly requestDigest: string;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly checkoutId: string;
    readonly intent: WorktreePublishIntent;
    readonly content: WorktreePublishContent;
    readonly suggestedUntrackedPaths: readonly string[];
    readonly reason: string;
    readonly policyRevision: number;
    readonly expiresAt: string;
  }) {
    const requestId = `wtp_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const now = DateTime.formatIso(yield* DateTime.now);
    const suggestedJson = encodeStringArray([...input.suggestedUntrackedPaths]);
    yield* ensurePolicyRow(input.sessionId);
    yield* sql`
      INSERT INTO jones_worktree_publish_requests (
        request_id, session_id, requester_label, requester_environment_id, requester_thread_id,
        idempotency_key, request_digest, thread_id, project_id, checkout_id,
        intent, content, suggested_untracked_json, reason, status, revision,
        policy_revision, created_at, updated_at, expires_at
      ) VALUES (
        ${requestId}, ${input.sessionId}, ${input.requesterLabel}, ${input.requesterEnvironmentId}, ${input.requesterThreadId},
        ${input.idempotencyKey}, ${input.requestDigest}, ${input.threadId}, ${input.projectId}, ${input.checkoutId},
        ${input.intent}, ${input.content}, ${suggestedJson}, ${input.reason}, 'pending', 1,
        ${input.policyRevision}, ${now}, ${now}, ${input.expiresAt}
      )
    `;
    bumpChange();
    const inserted = yield* findById(requestId);
    return inserted!;
  });

  const savePreflight = Effect.fn("WorktreePublishStore.savePreflight")(function* (input: {
    readonly requestId: string;
    readonly preflight: WorktreePublishPreflight;
    readonly incrementStale?: boolean;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const encoded = encodePreflight(input.preflight);
    yield* sql`
      UPDATE jones_worktree_publish_requests
      SET preflight_json = ${encoded},
          binding_digest = ${input.preflight.bindingDigest},
          stale_count = stale_count + ${input.incrementStale ? 1 : 0},
          revision = revision + 1,
          updated_at = ${now}
      WHERE request_id = ${input.requestId} AND status = 'pending'
    `;
    bumpChange();
    return yield* findById(input.requestId);
  });

  /**
   * Records executing intent and, for a takeover, its preparing fence in one transaction.
   * Either both rows change or neither does, so recovery never finds a takeover that
   * was executing without fence evidence. An active fence on the published branch refuses
   * the claim in the same transaction, whichever decision publishes it.
   */
  const claimExecution = Effect.fn("WorktreePublishStore.claimExecution")(function* (input: {
    readonly requestId: string;
    readonly decision: Exclude<WorktreePublishDecision, "deny">;
    readonly decidedBy: "owner" | "policy";
    readonly policyRevision: number;
    readonly approvedUntrackedPaths: readonly string[];
    readonly preflight: WorktreePublishPreflight;
    readonly destinationFingerprint?: string;
    readonly fence: PreparingFenceInput | null;
    /** The branch this execution pushes; a takeover's fence scope applies when omitted. */
    readonly fencedBranch?: FencedBranchScope | null;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const approvedJson = encodeStringArray([...input.approvedUntrackedPaths]);
    const encodedPreflight = encodeClaimedPreflight({
      ...input.preflight,
      ...(input.destinationFingerprint === undefined
        ? {}
        : { destinationFingerprint: input.destinationFingerprint, sentSnapshot: null }),
    });
    const fenceInput = input.fence;
    const fencedBranch = input.fencedBranch ?? fenceInput;
    const claim = Effect.gen(function* () {
      if (fencedBranch !== null) {
        const [active] = yield* sql<{ fence_id: string }>`
          SELECT fence_id FROM jones_worktree_takeover_fences
          WHERE common_dir_digest = ${fencedBranch.commonDirDigest}
            AND branch_ref = ${fencedBranch.branchRef}
            AND state IN ('preparing', 'held', 'release_requested')
        `;
        if (active !== undefined) return { status: "fenced" as const };
      }
      const [row] = yield* sql<{ request_id: string }>`
        UPDATE jones_worktree_publish_requests
        SET status = 'executing',
            decision = ${input.decision},
            decided_by = ${input.decidedBy},
            policy_revision = ${input.policyRevision},
            approved_untracked_json = ${approvedJson},
            preflight_json = ${encodedPreflight},
            binding_digest = ${input.preflight.bindingDigest},
            revision = revision + 1,
            updated_at = ${now}
        WHERE request_id = ${input.requestId} AND status = 'pending'
        RETURNING request_id
      `;
      if (row === undefined) return { status: "not_claimed" as const };
      if (fenceInput === null) return { status: "claimed" as const, fence: null };
      const fenceId = `wtf_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
      const [fenceRow] = yield* sql<FenceRow>`
        INSERT INTO jones_worktree_takeover_fences (
          fence_id, request_id, common_dir_digest, project_id, project_title,
          branch_ref, branch, checkout_id, holder_session_id, holder_label,
          state, generation, residual_local_changes, created_at, updated_at
        ) VALUES (
          ${fenceId}, ${input.requestId}, ${fenceInput.commonDirDigest}, ${fenceInput.projectId}, ${fenceInput.projectTitle},
          ${fenceInput.branchRef}, ${fenceInput.branch}, ${fenceInput.checkoutId}, ${fenceInput.holderSessionId}, ${fenceInput.holderLabel},
          'preparing', 1, ${fenceInput.residualLocalChanges ? 1 : 0}, ${now}, ${now}
        )
        RETURNING *
      `;
      if (fenceRow === undefined) {
        // A failed insert raises instead; dying here still rolls back the executing intent.
        return yield* Effect.die(new Error("Inserted takeover fence returned no row."));
      }
      return { status: "claimed" as const, fence: rowToFence(fenceRow) };
    });
    const outcome = yield* sql.withTransaction(claim);
    if (outcome.status === "claimed") bumpChange();
    return outcome;
  });

  /** False when the request is no longer executing. Its snapshot must not be sent then. */
  const recordSentSnapshot = Effect.fn("WorktreePublishStore.recordSentSnapshot")(
    function* (input: { readonly requestId: string; readonly result: WorktreePublishResult }) {
      const rows = yield* sql`
        UPDATE jones_worktree_publish_requests
        SET preflight_json = json_set(
          preflight_json, '$.sentSnapshot', json(${encodeResult(input.result)})
        )
        WHERE request_id = ${input.requestId} AND status = 'executing'
        RETURNING request_id
      `;
      return rows.length === 1;
    },
  );

  /**
   * Records how an execution ended, together with the handover fence it rests on. Writes nothing
   * and returns false when either is no longer as the caller saw it: another server on this
   * database may have ended the request or reclaimed the branch.
   */
  const settleExecution = Effect.fn("WorktreePublishStore.settleExecution")(function* (input: {
    readonly requestId: string;
    /**
     * The revision the caller read. Null for the server that ran the push: what the remote
     * confirmed to it outweighs a failure recorded while the push was still on its way.
     */
    readonly revision: number | null;
    readonly fence: WorktreeTakeoverFence | null;
    readonly outcome: { readonly result: WorktreePublishResult } | { readonly failureCode: string };
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const { requestId, revision, fence, outcome } = input;
    const result = "result" in outcome ? outcome.result : null;
    const rows = yield* sql`
      UPDATE jones_worktree_publish_requests
      SET status = ${result === null ? "failed" : "published"},
          result_json = ${result === null ? null : encodeResult(result)},
          failure_code = ${"failureCode" in outcome ? outcome.failureCode : null},
          scratch_path = NULL,
          revision = revision + 1,
          updated_at = ${now},
          terminal_at = ${now}
      WHERE request_id = ${requestId}
        AND (
          (${revision} IS NULL AND status IN ('executing', 'failed'))
          OR (revision = ${revision} AND status = 'executing')
        )
        AND (
          ${fence?.fenceId ?? null} IS NULL
          OR EXISTS (
            SELECT 1 FROM jones_worktree_takeover_fences
            WHERE fence_id = ${fence?.fenceId ?? null}
              AND state = ${fence?.state ?? null}
              AND generation = ${fence?.generation ?? null}
          )
        )
      RETURNING request_id
    `;
    if (rows.length === 0) return false;
    if (fence !== null && result !== null) {
      yield* sql`
        UPDATE jones_worktree_takeover_fences
        SET state = 'held', handoff_sha = ${result.sha}, updated_at = ${now}
        WHERE fence_id = ${fence.fenceId}
      `;
    }
    bumpChange();
    return true;
  }, sql.withTransaction);

  const markFailed = Effect.fn("WorktreePublishStore.markFailed")(function* (input: {
    readonly requestId: string;
    readonly failureCode: string;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE jones_worktree_publish_requests
      SET status = 'failed',
          failure_code = ${input.failureCode},
          scratch_path = NULL,
          revision = revision + 1,
          updated_at = ${now},
          terminal_at = ${now}
      WHERE request_id = ${input.requestId} AND status IN ('pending', 'executing')
    `;
    bumpChange();
    return yield* findById(input.requestId);
  });

  /**
   * Settles an execution that failed without changing the remote: its preparing fence is
   * aborted and the request marked failed in one transaction. If either write fails,
   * neither applies, and the request stays executing with its fence for restart recovery.
   */
  const finalizeFailedExecution = Effect.fn("WorktreePublishStore.finalizeFailedExecution")(
    function* (input: {
      readonly requestId: string;
      readonly failureCode: string;
      readonly fenceId: string | null;
    }) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const fenceId = input.fenceId;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (fenceId !== null) {
            yield* sql`
              UPDATE jones_worktree_takeover_fences
              SET state = 'aborted', updated_at = ${now}
              WHERE fence_id = ${fenceId} AND state = 'preparing'
            `;
          }
          yield* sql`
            UPDATE jones_worktree_publish_requests
            SET status = 'failed',
                failure_code = ${input.failureCode},
                scratch_path = NULL,
                revision = revision + 1,
                updated_at = ${now},
                terminal_at = ${now}
            WHERE request_id = ${input.requestId} AND status = 'executing'
          `;
        }),
      );
      bumpChange();
      return yield* findById(input.requestId);
    },
  );

  /** Takes back an execution that sent nothing, so its owner can review the request again. */
  const returnToPending = Effect.fn("WorktreePublishStore.returnToPending")(function* (
    requestId: string,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    // A request has one fence at most, so the unused one goes and a new approval can add its own.
    yield* sql`
      DELETE FROM jones_worktree_takeover_fences
      WHERE request_id = ${requestId} AND state = 'preparing'
    `;
    yield* sql`
      UPDATE jones_worktree_publish_requests
      SET status = 'pending',
          decision = NULL,
          decided_by = NULL,
          approved_untracked_json = '[]',
          revision = revision + 1,
          updated_at = ${now}
      WHERE request_id = ${requestId} AND status = 'executing'
    `;
    bumpChange();
  }, sql.withTransaction);

  const markDenied = Effect.fn("WorktreePublishStore.markDenied")(function* (input: {
    readonly requestId: string;
    readonly denyReason: string | null;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ request_id: string }>`
      UPDATE jones_worktree_publish_requests
      SET status = 'denied',
          decision = 'deny',
          decided_by = 'owner',
          deny_reason = ${input.denyReason},
          revision = revision + 1,
          updated_at = ${now},
          terminal_at = ${now}
      WHERE request_id = ${input.requestId} AND status = 'pending'
      RETURNING request_id
    `;
    if (row !== undefined) bumpChange();
    return yield* findById(input.requestId);
  });

  const markCancelled = Effect.fn("WorktreePublishStore.markCancelled")(function* (
    requestId: string,
    sessionId: AuthSessionId,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ request_id: string }>`
      UPDATE jones_worktree_publish_requests
      SET status = 'cancelled',
          revision = revision + 1,
          updated_at = ${now},
          terminal_at = ${now}
      WHERE request_id = ${requestId} AND session_id = ${sessionId} AND status = 'pending'
      RETURNING request_id
    `;
    if (row !== undefined) bumpChange();
    return yield* findById(requestId);
  });

  const listOwnerRequests = Effect.fn("WorktreePublishStore.listOwnerRequests")(function* () {
    if (!(yield* tableExists(REQUESTS_TABLE))) return [];
    const rows = yield* sql<RequestRow>`
      SELECT * FROM jones_worktree_publish_requests
      ORDER BY CASE WHEN status IN ('pending', 'executing') THEN 0 ELSE 1 END,
               created_at DESC
      LIMIT 100
    `;
    return rows.map((row) => rowToStored(row).item);
  });

  const listExecutingRequestIds = Effect.fn("WorktreePublishStore.listExecutingRequestIds")(
    function* () {
      if (!(yield* tableExists(REQUESTS_TABLE))) return [];
      const rows = yield* sql<Pick<RequestRow, "request_id">>`
      SELECT request_id FROM jones_worktree_publish_requests WHERE status = 'executing'
    `;
      return rows.map((row) => row.request_id);
    },
  );

  const findActiveFenceForBranch = Effect.fn("WorktreePublishStore.findActiveFenceForBranch")(
    function* (commonDirDigest: string, branchRef: string) {
      if (!(yield* tableExists(FENCES_TABLE))) return null;
      const [row] = yield* sql<FenceRow>`
      SELECT * FROM jones_worktree_takeover_fences
      WHERE common_dir_digest = ${commonDirDigest}
        AND branch_ref = ${branchRef}
        AND state IN ('preparing', 'held', 'release_requested')
    `;
      return row === undefined ? null : rowToFence(row);
    },
  );

  const findFenceByRequestId = Effect.fn("WorktreePublishStore.findFenceByRequestId")(function* (
    requestId: string,
  ) {
    if (!(yield* tableExists(FENCES_TABLE))) return null;
    const [row] = yield* sql<FenceRow>`
      SELECT * FROM jones_worktree_takeover_fences WHERE request_id = ${requestId}
    `;
    return row === undefined ? null : rowToFence(row);
  });

  const findFenceById = Effect.fn("WorktreePublishStore.findFenceById")(function* (
    fenceId: string,
  ) {
    if (!(yield* tableExists(FENCES_TABLE))) return null;
    const [row] = yield* sql<FenceRow>`
      SELECT * FROM jones_worktree_takeover_fences WHERE fence_id = ${fenceId}
    `;
    return row === undefined ? null : rowToFence(row);
  });

  const listActiveFences = Effect.fn("WorktreePublishStore.listActiveFences")(function* () {
    if (!(yield* tableExists(FENCES_TABLE))) return [];
    const rows = yield* sql<FenceRow>`
      SELECT * FROM jones_worktree_takeover_fences
      WHERE state IN ('preparing', 'held', 'release_requested')
      ORDER BY created_at DESC
      LIMIT 100
    `;
    return rows.map(rowToFence);
  });

  const requestFenceRelease = Effect.fn("WorktreePublishStore.requestFenceRelease")(
    function* (input: {
      readonly requestId: string;
      readonly holderSessionId: AuthSessionId;
      readonly releaseSha: string;
      readonly expectedGeneration?: number | undefined;
    }) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const [row] =
        input.expectedGeneration === undefined
          ? yield* sql<{ fence_id: string }>`
            UPDATE jones_worktree_takeover_fences
            SET state = 'release_requested',
                release_sha = ${input.releaseSha},
                generation = generation + 1,
                updated_at = ${now}
            WHERE request_id = ${input.requestId}
              AND holder_session_id = ${input.holderSessionId}
              AND state IN ('held', 'release_requested')
            RETURNING fence_id
          `
          : yield* sql<{ fence_id: string }>`
            UPDATE jones_worktree_takeover_fences
            SET state = 'release_requested',
                release_sha = ${input.releaseSha},
                generation = generation + 1,
                updated_at = ${now}
            WHERE request_id = ${input.requestId}
              AND holder_session_id = ${input.holderSessionId}
              AND state IN ('held', 'release_requested')
              AND generation = ${input.expectedGeneration}
            RETURNING fence_id
          `;
      if (row !== undefined) bumpChange();
      return {
        updated: row !== undefined,
        fence: yield* findFenceByRequestId(input.requestId),
      };
    },
  );

  /** Compare-and-swap on the generation the caller validated, so a racing release loses cleanly. */
  const reclaimFence = Effect.fn("WorktreePublishStore.reclaimFence")(function* (
    fenceId: string,
    expectedGeneration: number,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ fence_id: string }>`
      UPDATE jones_worktree_takeover_fences
      SET state = 'reclaimed',
          generation = generation + 1,
          updated_at = ${now}
      WHERE fence_id = ${fenceId}
        AND state IN ('preparing', 'held', 'release_requested')
        AND generation = ${expectedGeneration}
      RETURNING fence_id
    `;
    if (row !== undefined) bumpChange();
    return {
      updated: row !== undefined,
      fence: yield* findFenceById(fenceId),
    };
  });

  return {
    currentRevision,
    waitForChange,
    getSettings,
    updateSettings,
    getLinkPolicy,
    listLinkPolicies,
    updateLinkPolicy,
    expirePendingRequests,
    findByIdempotencyKey,
    findById,
    countSessionRateLimits,
    insertRequest,
    savePreflight,
    claimExecution,
    recordSentSnapshot,
    settleExecution,
    markFailed,
    finalizeFailedExecution,
    returnToPending,
    markDenied,
    markCancelled,
    listOwnerRequests,
    listExecutingRequestIds,
    findActiveFenceForBranch,
    findFenceByRequestId,
    findFenceById,
    listActiveFences,
    requestFenceRelease,
    reclaimFence,
  };
}

export type WorktreePublishStore = ReturnType<typeof makeWorktreePublishStore>;
