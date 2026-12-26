// oxlint-disable effecttsgo/node-builtin-import -- Canonical realpath matching and SHA-256 request digests.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WORKTREE_PUBLISH_OUTCOME_UNKNOWN } from "@t3tools/contracts/jones/worktreePublish";
import type {
  WorktreePublishActiveConsumer,
  WorktreePublishDecision,
  WorktreePublishOwnerDecideInput,
  WorktreePublishOwnerDecideResult,
  WorktreePublishOwnerItem,
  WorktreePublishOwnerListResult,
  WorktreePublishPeerReleaseInput,
  WorktreePublishPeerReleaseResult,
  WorktreePublishPeerStatus,
  WorktreePublishPeerSubmitInput,
  WorktreePublishPolicySnapshot,
  WorktreePublishPolicyUpdateInput,
  WorktreePublishPreflight,
  WorktreePublishReclaimInput,
  WorktreePublishReclaimResult,
  WorktreePublishResult,
  WorktreeTakeoverFence,
} from "@t3tools/contracts/jones/worktreePublish";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { protectedRoots } from "../workspaceInspection/disclosure.ts";
import { makeBoundedGit } from "../workspaceInspection/git.ts";
import { resolveWorktrees } from "../workspaceInspection/worktrees.ts";
import {
  readEarlierPush,
  computeCommonDirDigest,
  inspectCheckoutForPublish,
  pushCleanBranch,
  pushWipSnapshot,
  reclaimFastForwardLocalBranch,
  removeExactScratchPath,
  WorktreePublishGitError,
} from "./publishGit.ts";
import { repositoryFingerprint } from "../workspaceInspection/snapshotGit.ts";
import {
  makeWorktreePublishStore,
  type StoredWorktreePublishRequest,
} from "./WorktreePublishStore.ts";

const PENDING_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_PER_SESSION = 5;
const MAX_REQUESTS_PER_HOUR = 20;
/** Something changed between the review and the push, so nothing was sent. */
const CHANGED_SINCE_REVIEW = new Set([
  "stale_preflight",
  "remote_default_changed",
  "remote_tip_changed",
  "unpushed_commits_changed",
]);

/** What a card showed at most before it could open the whole list. */
const OLDER_CARD = { commits: 8, files: 12 };

export class WorktreePublishError extends Schema.TaggedError<WorktreePublishError>()(
  "WorktreePublishError",
  {
    code: Schema.Literals([
      "denied",
      "not_found",
      "conflict",
      "invalid_request",
      "rate_limited",
      "precondition_failed",
      "git_failed",
      "unavailable",
    ]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface PeerPublishPrincipal {
  readonly sessionId: AuthSessionId;
  readonly label: string;
}

interface ThreadLookupRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly worktree_path: unknown;
  readonly branch: unknown;
}

interface ProjectLookupRow {
  readonly project_id: string;
  readonly title: string;
  readonly workspace_root: string;
}

function toPeerStatus(item: WorktreePublishOwnerItem): WorktreePublishPeerStatus {
  return {
    requestId: item.requestId,
    status: item.status,
    revision: item.revision,
    expiresAt: item.expiresAt,
    result: item.status === "published" ? item.result : null,
    failureCode: item.status === "failed" ? item.failureCode : null,
  };
}

const TAKEOVER_FENCE_MISSING = "takeover_fence_missing";
const TAKEOVER_FENCE_NOT_HELD = "takeover_fence_not_held";
const MAX_WARNING_LENGTH = 512;

/**
 * Evidence that a takeover actually transferred ownership: the request's own fence,
 * held at the commit that was published.
 */
/** Adds a handover's ownership to a result. It holds once the store has recorded both together. */
function transferredResult(
  result: WorktreePublishResult,
  fence: WorktreeTakeoverFence | null,
): WorktreePublishResult {
  return fence === null
    ? result
    : {
        ...result,
        ownership: "transferred",
        fenceId: fence.fenceId,
        fenceGeneration: fence.generation,
      };
}

function boundedWarning(text: string): string {
  return text.length <= MAX_WARNING_LENGTH ? text : `${text.slice(0, MAX_WARNING_LENGTH - 3)}...`;
}

function computeRequestDigest(input: WorktreePublishPeerSubmitInput): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        threadId: input.threadId,
        checkoutId: input.checkoutId ?? null,
        intent: input.intent,
        content: input.content,
        suggestedUntrackedPaths: input.suggestedUntrackedPaths ?? [],
        reason: input.reason,
      }),
    )
    .digest("hex");
}

export class WorktreePublish extends Context.Service<
  WorktreePublish,
  {
    readonly submitPeerRequest: (
      principal: PeerPublishPrincipal,
      input: WorktreePublishPeerSubmitInput,
    ) => Effect.Effect<WorktreePublishPeerStatus, WorktreePublishError>;
    readonly getPeerStatus: (
      principal: PeerPublishPrincipal,
      requestId: string,
      waitMs?: number,
    ) => Effect.Effect<WorktreePublishPeerStatus, WorktreePublishError>;
    readonly cancelPeerRequest: (
      principal: PeerPublishPrincipal,
      requestId: string,
    ) => Effect.Effect<WorktreePublishPeerStatus, WorktreePublishError>;
    readonly releasePeerTakeover: (
      principal: PeerPublishPrincipal,
      requestId: string,
      input: WorktreePublishPeerReleaseInput,
    ) => Effect.Effect<WorktreePublishPeerReleaseResult, WorktreePublishError>;
    readonly listOwnerRequests: (options?: {
      readonly afterRevision?: number;
      readonly waitMs?: number;
    }) => Effect.Effect<WorktreePublishOwnerListResult, WorktreePublishError>;
    readonly getOwnerRequest: (
      requestId: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<WorktreePublishOwnerItem, WorktreePublishError>;
    readonly decideOwnerRequest: (
      requestId: string,
      input: WorktreePublishOwnerDecideInput,
    ) => Effect.Effect<WorktreePublishOwnerDecideResult, WorktreePublishError>;
    readonly getOwnerPolicy: () => Effect.Effect<
      WorktreePublishPolicySnapshot,
      WorktreePublishError
    >;
    readonly updateOwnerPolicy: (
      input: WorktreePublishPolicyUpdateInput,
    ) => Effect.Effect<WorktreePublishPolicySnapshot, WorktreePublishError>;
    readonly reclaimOwnerTakeover: (
      fenceId: string,
      input: WorktreePublishReclaimInput,
    ) => Effect.Effect<WorktreePublishReclaimResult, WorktreePublishError>;
    readonly checkBranchFenced: (
      worktreeRoot: string,
      branch: string,
    ) => Effect.Effect<WorktreeTakeoverFence | null, WorktreePublishError>;
    readonly reconcileInterrupted: () => Effect.Effect<void, WorktreePublishError>;
  }
>()("t3/jones/worktreePublish/WorktreePublishService/WorktreePublish") {}

// Longer than a push can run, so one whose caller or server went away has ended before it is judged.
export const RECOVERY_DELAY = Duration.minutes(5);
// Hourly for about a week: a checkout that is gone for good never settles.
const RECOVERY_RETRY = {
  schedule: Schedule.exponential(RECOVERY_DELAY).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.hours(1))),
    ),
  ),
  times: 7 * 24,
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const store = makeWorktreePublishStore(sql);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const executeGate = yield* Semaphore.make(1);
  const recovery = yield* FiberMap.make<string>();
  // Serializes the fence generation transitions that race each other: a holder's
  // release and an owner reclaim's validate-and-reserve step. The generation
  // compare-and-swap in the store remains the guard across processes.
  const fenceGate = yield* Semaphore.make(1);
  const protectedPaths = [config.stateDir, config.secretsDir, config.authorityStateDir];

  const mapSqlError = () =>
    new WorktreePublishError({
      code: "unavailable",
      reason: "Worktree publishing state is currently unavailable.",
    });

  // Unknown fence state never clears a branch for publication.
  const fenceStateUnavailable = () =>
    new WorktreePublishError({
      code: "unavailable",
      reason:
        "Whether this branch is handed over to another environment could not be verified. Nothing was published; try again.",
    });

  const resolveThreadAndCheckout = Effect.fn("WorktreePublish.resolveThreadAndCheckout")(function* (
    threadId: ThreadId,
    requestedCheckoutId?: string,
  ) {
    const [thread] = yield* sql<ThreadLookupRow>`
      SELECT
        thread_id,
        project_id,
        json_extract(payload_json, '$.worktreePath') AS worktree_path,
        json_extract(payload_json, '$.branch') AS branch
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL AND json_valid(payload_json)
    `.pipe(Effect.mapError(mapSqlError));
    if (thread === undefined) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "The requested thread is unavailable on this environment.",
      });
    }
    const projectId = ProjectId.make(thread.project_id);
    const [project] = yield* sql<ProjectLookupRow>`
      SELECT project_id, title, workspace_root
      FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
    `.pipe(Effect.mapError(mapSqlError));
    if (project === undefined) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "The requested thread is unavailable on this environment.",
      });
    }
    const worktreePath =
      typeof thread.worktree_path === "string" && thread.worktree_path.trim().length > 0
        ? thread.worktree_path
        : null;
    const deniedRoots = yield* Effect.tryPromise({
      try: () => protectedRoots(protectedPaths),
      catch: mapSqlError,
    });
    const resolved = yield* Effect.tryPromise({
      try: (signal) => {
        const git = makeBoundedGit(performance.now() + 15_000, signal, 10_000);
        return resolveWorktrees(
          git,
          projectId,
          project.workspace_root,
          [{ id: threadId, worktreePath }],
          deniedRoots,
        );
      },
      catch: () =>
        new WorktreePublishError({
          code: "not_found",
          reason: "The requested thread is unavailable on this environment.",
        }),
    });
    const checkout =
      requestedCheckoutId !== undefined
        ? resolved.checkouts.find((c) => c.checkoutId === requestedCheckoutId)
        : resolved.checkouts[0];
    if (checkout === undefined) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "The requested thread is unavailable on this environment.",
      });
    }
    return {
      threadId,
      projectId,
      projectTitle: project.title,
      checkout,
      deniedRoots,
    };
  });

  const inspectActiveConsumers = Effect.fn("WorktreePublish.inspectActiveConsumers")(function* (
    projectId: ProjectId,
    targetThreadId: ThreadId,
    worktreeRoot: string,
  ): Effect.fn.Return<WorktreePublishActiveConsumer[], WorktreePublishError> {
    const canonicalTarget = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(worktreeRoot).catch(() => worktreeRoot),
      catch: mapSqlError,
    });
    const matchesTarget = async (rawPath: unknown): Promise<boolean> => {
      if (typeof rawPath !== "string" || rawPath.trim().length === 0) return false;
      if (rawPath === worktreeRoot || rawPath === canonicalTarget) return true;
      const real = await NodeFSP.realpath(rawPath).catch(() => rawPath);
      return real === canonicalTarget || real === worktreeRoot;
    };

    // Fail closed if workload inventory cannot be read.
    const runs = yield* sql<{
      run_id: string;
      thread_id: string;
      status: string;
      worktree_path: unknown;
    }>`
      SELECT r.run_id, r.thread_id, r.status, json_extract(t.payload_json, '$.worktreePath') AS worktree_path
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE t.deleted_at IS NULL
        AND t.project_id = ${projectId}
        AND json_valid(t.payload_json)
        AND r.status NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'rolled_back')
      LIMIT 200
    `.pipe(Effect.mapError(mapSqlError));

    const consumers: WorktreePublishActiveConsumer[] = [];
    for (const r of runs) {
      const sameCheckout =
        r.thread_id === targetThreadId ||
        (yield* Effect.tryPromise({
          try: () => matchesTarget(r.worktree_path),
          catch: mapSqlError,
        }));
      if (sameCheckout) {
        consumers.push({
          kind: r.status === "queued" ? ("queued_run" as const) : ("active_run" as const),
          threadId: ThreadId.make(r.thread_id),
          label: `${r.status} run (${r.run_id.slice(0, 24)})`,
        });
      }
    }

    // Check scheduled tasks if table exists
    const [hasSchedules] = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_tasks'
    `.pipe(Effect.mapError(mapSqlError));
    if (hasSchedules !== undefined) {
      const tasks = yield* sql<{
        task_id: string;
        thread_id: string | null;
        strategy_path: unknown;
        thread_path: unknown;
      }>`
        SELECT
          s.task_id,
          s.thread_id,
          json_extract(s.workspace_strategy_json, '$.worktreePath') AS strategy_path,
          json_extract(t.payload_json, '$.worktreePath') AS thread_path
        FROM scheduled_tasks s
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
        WHERE (s.enabled = 1 OR s.last_run_status = 'running')
        LIMIT 200
      `.pipe(Effect.mapError(mapSqlError));
      for (const task of tasks) {
        const matched = yield* Effect.tryPromise({
          try: async () =>
            task.thread_id === targetThreadId ||
            (await matchesTarget(task.strategy_path)) ||
            (await matchesTarget(task.thread_path)),
          catch: mapSqlError,
        });
        if (matched) {
          consumers.push({
            kind: "schedule",
            threadId: task.thread_id === null ? null : ThreadId.make(task.thread_id),
            label: `Scheduled task ${task.task_id.slice(0, 24)}`,
          });
        }
      }
    }

    const [hasWebhooks] = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_webhook_pending'
    `.pipe(Effect.mapError(mapSqlError));
    if (hasWebhooks !== undefined) {
      const pending = yield* sql<{ delivery_id: string; worktree_path: unknown }>`
        SELECT
          delivery_id,
          json_extract(task_json, '$.workspaceStrategy.worktreePath') AS worktree_path
        FROM scheduled_task_webhook_pending
        WHERE state IN ('pending', 'dispatching', 'running')
          AND json_extract(task_json, '$.workspaceStrategy.type') = 'existing_worktree'
        LIMIT 100
      `.pipe(Effect.mapError(mapSqlError));
      for (const delivery of pending) {
        const matched = yield* Effect.tryPromise({
          try: () => matchesTarget(delivery.worktree_path),
          catch: mapSqlError,
        });
        if (matched) {
          consumers.push({
            kind: "pending_webhook",
            threadId: null,
            label: `Pending webhook ${delivery.delivery_id.slice(0, 24)}`,
          });
        }
      }
    }

    return consumers;
  });

  const runPreflightForStored = Effect.fn("WorktreePublish.runPreflightForStored")(function* (
    stored: StoredWorktreePublishRequest,
  ) {
    const { item } = stored;
    const resolved = yield* resolveThreadAndCheckout(item.threadId, item.checkoutId);
    const activeConsumers = yield* inspectActiveConsumers(
      resolved.projectId,
      resolved.threadId,
      resolved.checkout.root,
    );
    let existingFence: WorktreeTakeoverFence | null = null;
    if (resolved.checkout.branch !== null) {
      const commonDigest = yield* Effect.tryPromise({
        try: () => computeCommonDirDigest(resolved.checkout.root),
        catch: fenceStateUnavailable,
      });
      if (commonDigest === null) return yield* fenceStateUnavailable();
      existingFence = yield* store
        .findActiveFenceForBranch(commonDigest, `refs/heads/${resolved.checkout.branch}`)
        .pipe(Effect.mapError(fenceStateUnavailable));
    }
    const policy = yield* store.getLinkPolicy(item.sessionId).pipe(Effect.mapError(mapSqlError));
    const inspection = yield* Effect.tryPromise({
      try: () =>
        inspectCheckoutForPublish({
          requestId: item.requestId,
          checkoutId: resolved.checkout.checkoutId,
          projectId: resolved.projectId,
          projectTitle: resolved.projectTitle,
          root: resolved.checkout.root,
          deniedRoots: resolved.deniedRoots,
          intent: item.intent,
          suggestedUntrackedPaths: item.suggestedUntrackedPaths,
          policyRevision: policy?.revision ?? stored.policyRevision ?? 0,
          sessionId: item.sessionId,
          activeConsumers,
          existingFence,
        }),
      catch: (cause) =>
        new WorktreePublishError({
          code: "git_failed",
          reason:
            cause instanceof Error ? cause.message : "Failed to inspect worktree for publication.",
        }),
    });
    return { resolved, inspection };
  });

  const executeApprovedPublish = Effect.fn("WorktreePublish.executeApprovedPublish")(
    function* (input: {
      readonly stored: StoredWorktreePublishRequest;
      readonly decision: Exclude<WorktreePublishDecision, "deny">;
      readonly decidedBy: "owner" | "policy";
      /** What was approved; undefined when an older client did not say. */
      readonly expectedBindingDigest: string | undefined;
      readonly fullListAvailable: boolean;
      readonly approvedUntrackedPaths: readonly string[];
    }): Effect.fn.Return<WorktreePublishOwnerDecideResult, WorktreePublishError> {
      return yield* executeGate.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* store
            .findById(input.stored.item.requestId)
            .pipe(Effect.mapError(mapSqlError));
          if (latest === null) {
            return yield* new WorktreePublishError({
              code: "not_found",
              reason: "Publish request not found.",
            });
          }
          if (latest.item.status !== "pending") {
            return yield* new WorktreePublishError({
              code: "conflict",
              reason: `Publish request is already ${latest.item.status}.`,
            });
          }

          const askAgain = Effect.fn("WorktreePublish.askAgain")(function* (
            current: WorktreePublishPreflight,
          ) {
            const refreshed = yield* store
              .savePreflight({
                requestId: latest.item.requestId,
                preflight: current,
                incrementStale: true,
              })
              .pipe(Effect.mapError(mapSqlError));
            return { item: refreshed!.item, stale: true };
          });

          const { resolved, inspection } = yield* runPreflightForStored(latest);
          const { preflight } = inspection;

          // Every approval names the review it is for. Anything else gets the current one back.
          if (preflight.bindingDigest !== input.expectedBindingDigest) {
            return yield* askAgain(preflight);
          }
          const { stagedFiles, stagedCount, unstagedFiles, unstagedCount } = preflight;
          if (
            !input.fullListAvailable &&
            (preflight.unpushedCount > OLDER_CARD.commits ||
              (input.decision === "push_wip_snapshot" &&
                Math.max(stagedCount ?? 0, unstagedCount ?? 0) > OLDER_CARD.files))
          ) {
            return yield* new WorktreePublishError({
              code: "precondition_failed",
              reason:
                "This version of the app does not show everything that would be sent. Nothing was published. Update the app, then review the request again.",
            });
          }

          // Validate preconditions
          if (preflight.blockers.length > 0) {
            return yield* new WorktreePublishError({
              code: "precondition_failed",
              reason: preflight.blockers[0]!,
            });
          }
          if (
            preflight.branch === null ||
            preflight.headSha === null ||
            inspection.destination === null
          ) {
            return yield* new WorktreePublishError({
              code: "precondition_failed",
              reason: "Checkout requires a named branch, commit, and configured push remote.",
            });
          }
          const destination = inspection.destination;
          const commitSecrets = preflight.secretWarnings.filter((w) => w.source === "commit");
          if (commitSecrets.length > 0) {
            return yield* new WorktreePublishError({
              code: "precondition_failed",
              reason: `Blocked: unpushed commit touches sensitive content (${commitSecrets[0]!.rule} in ${commitSecrets[0]!.path}).`,
            });
          }

          const policy = yield* store
            .getLinkPolicy(latest.item.sessionId)
            .pipe(Effect.mapError(mapSqlError));
          const policyRevision = policy?.revision ?? 0;

          const publishesBranch =
            input.decision === "push_branch" || input.decision === "hand_over";
          if (publishesBranch) {
            // A takeover fence means a peer holds this branch: no publication path, whether
            // a handover, an owner-approved push or a policy push, may push over it.
            if (preflight.existingFence !== null) {
              return yield* new WorktreePublishError({
                code: "conflict",
                reason: `Branch '${preflight.branch}' is handed over to ${preflight.existingFence.holderLabel} (takeover fence ${preflight.existingFence.fenceId}). Reclaim ownership before publishing it.`,
              });
            }
            if (!preflight.isFastForward) {
              return yield* new WorktreePublishError({
                code: "precondition_failed",
                reason:
                  "Remote branch cannot be fast-forwarded. Force-push is disabled; reconcile locally first.",
              });
            }
          }

          if (input.decision === "hand_over") {
            if (latest.item.intent !== "takeover") {
              return yield* new WorktreePublishError({
                code: "invalid_request",
                reason: "Branch handover is only valid for takeover requests.",
              });
            }
            if (preflight.hasDirtyTracked) {
              return yield* new WorktreePublishError({
                code: "precondition_failed",
                reason:
                  "Takeover requires a clean tracked working tree. Commit changes or push a WIP snapshot instead.",
              });
            }
            if (preflight.activeConsumers.length > 0) {
              return yield* new WorktreePublishError({
                code: "precondition_failed",
                reason: `Checkout is not idle (${preflight.activeConsumers[0]!.label}). Stop or wait for active work before handover.`,
              });
            }
          }

          if (
            input.decision === "push_wip_snapshot" &&
            (stagedFiles.length !== stagedCount || unstagedFiles.length !== unstagedCount)
          ) {
            return yield* new WorktreePublishError({
              code: "precondition_failed",
              reason:
                "A snapshot would send more changed files than a review can list. Commit some of them first.",
            });
          }

          // Validate approved untracked paths are strictly a subset of safe candidates
          const safeUntrackedSet = new Set(preflight.untrackedCandidates.map((c) => c.path));
          const validatedUntracked: string[] = [];
          for (const p of input.approvedUntrackedPaths) {
            if (!safeUntrackedSet.has(p)) {
              return yield* new WorktreePublishError({
                code: "precondition_failed",
                reason: `Untracked path '${p}' is not eligible for publication (ignored, protected, secret-flagged, or missing).`,
              });
            }
            validatedUntracked.push(p);
          }

          // Record durable executing intent before any Git network side effect. A takeover's
          // 'preparing' fence commits with it, so a crash never leaves a takeover without fence
          // evidence; the same transaction refuses a branch fenced since the preflight.
          const branchRef = `refs/heads/${preflight.branch}`;
          const claim = yield* store
            .claimExecution({
              requestId: latest.item.requestId,
              decision: input.decision,
              decidedBy: input.decidedBy,
              policyRevision,
              approvedUntrackedPaths:
                input.decision === "push_wip_snapshot" ? validatedUntracked : [],
              preflight,
              destinationFingerprint: destination.fingerprint,
              fencedBranch: publishesBranch
                ? { commonDirDigest: inspection.commonDirDigest, branchRef }
                : null,
              fence:
                input.decision === "hand_over"
                  ? {
                      commonDirDigest: inspection.commonDirDigest,
                      projectId: resolved.projectId,
                      projectTitle: resolved.projectTitle,
                      branchRef,
                      branch: preflight.branch,
                      checkoutId: resolved.checkout.checkoutId,
                      holderSessionId: latest.item.sessionId,
                      holderLabel: latest.item.requesterLabel,
                      residualLocalChanges: preflight.untrackedCandidates.length > 0,
                    }
                  : null,
            })
            .pipe(Effect.mapError(mapSqlError));
          if (claim.status === "fenced") {
            yield* store
              .markFailed({
                requestId: latest.item.requestId,
                failureCode: "branch_already_fenced",
              })
              .pipe(Effect.mapError(mapSqlError));
            return yield* new WorktreePublishError({
              code: "conflict",
              reason: "Another takeover fence is already active on this branch.",
            });
          }
          if (claim.status === "not_claimed") {
            return yield* new WorktreePublishError({
              code: "conflict",
              reason: "Publish request could not be claimed for execution.",
            });
          }
          const fence = claim.fence;

          const publishedAt = DateTime.formatIso(yield* DateTime.now);
          let snapshotRecorded = false;
          const pushAttempt = yield* Effect.result(
            Effect.tryPromise({
              try: async (): Promise<WorktreePublishResult> => {
                if (input.decision === "push_wip_snapshot") {
                  let result: WorktreePublishResult | undefined;
                  const { mayHoldMore } = await pushWipSnapshot({
                    requestId: latest.item.requestId,
                    root: resolved.checkout.root,
                    deniedRoots: resolved.deniedRoots,
                    destination,
                    defaultBranch: inspection.defaultBranch,
                    branch: preflight.branch!,
                    pinnedHeadSha: preflight.headSha!,
                    reviewedCommits: preflight.unpushedSubjects,
                    content: inspection.content,
                    approvedUntrackedPaths: validatedUntracked,
                    // Recovery needs it when this server stops before the push is recorded.
                    beforePush: async (wip) => {
                      result = {
                        repository: destination.repositoryFingerprint,
                        remoteName: destination.remoteName,
                        remoteDisplay: destination.remoteDisplay,
                        ref: wip.fullRef,
                        branch: preflight.branch!,
                        sha: wip.workingCommit,
                        baseCommit: preflight.headSha!,
                        stagedCommit: wip.stagedCommit,
                        workingCommit: wip.workingCommit,
                        mode: "wip_snapshot",
                        ownership: "origin",
                        omissionCounts: inspection.content.omissionCounts,
                        includedUntrackedCount: validatedUntracked.length,
                        publishedAt,
                        fenceId: null,
                        fenceGeneration: null,
                      };
                      snapshotRecorded = await runPromise(
                        store.recordSentSnapshot({ requestId: latest.item.requestId, result }),
                      );
                      if (!snapshotRecorded) {
                        throw new WorktreePublishGitError(
                          "publish_already_settled",
                          "The request was settled elsewhere before its snapshot was sent. Nothing was sent.",
                        );
                      }
                    },
                  });
                  return { ...result!, ...(mayHoldMore ? { mayHoldUnreviewedCommits: true } : {}) };
                }
                const pushed = await pushCleanBranch({
                  root: resolved.checkout.root,
                  destination,
                  defaultBranch: inspection.defaultBranch,
                  branch: preflight.branch!,
                  pinnedHeadSha: preflight.headSha!,
                  reviewedCommits: preflight.unpushedSubjects,
                  expectedRemoteTipSha: preflight.remoteTipSha,
                });
                return {
                  repository: destination.repositoryFingerprint,
                  remoteName: destination.remoteName,
                  remoteDisplay: destination.remoteDisplay,
                  ref: pushed.fullRef,
                  branch: preflight.branch!,
                  sha: pushed.verifiedSha,
                  baseCommit: preflight.headSha!,
                  stagedCommit: null,
                  workingCommit: null,
                  mode: "branch",
                  // Provisional: a takeover reports 'transferred' only together with its fence.
                  ownership: "origin",
                  omissionCounts: [],
                  includedUntrackedCount: 0,
                  publishedAt,
                  fenceId: null,
                  fenceGeneration: null,
                  ...(pushed.mayHoldMore ? { mayHoldUnreviewedCommits: true } : {}),
                };
              },
              // An unexpected failure cannot say whether anything was sent, except before a snapshot
              // was recorded.
              catch: (cause) =>
                cause instanceof WorktreePublishGitError
                  ? cause
                  : new WorktreePublishGitError(
                      "git_push_failed",
                      cause instanceof Error ? cause.message : "Git push failed.",
                      {
                        remoteOutcome:
                          publishesBranch || snapshotRecorded ? "unknown" : "unchanged",
                      },
                    ),
            }),
          );

          if (pushAttempt._tag === "Failure") {
            const gitErr = pushAttempt.failure;
            // A push that may have reached the remote stays executing with its fence, so recovery
            // can read the remote and settle it.
            if (gitErr.remoteOutcome === "unknown") {
              yield* Effect.logWarning("WorktreePublish push outcome is unknown", {
                requestId: latest.item.requestId,
                code: gitErr.code,
              });
              return yield* new WorktreePublishError({
                code: "git_failed",
                reason: boundedWarning(
                  `${gitErr.message} The request stays executing${fence === null ? "" : ", with its takeover fence,"} until recovery confirms the remote branch.`,
                ),
              });
            }
            // A snapshot's branch that is taken stays taken, so a new review could not help.
            const canAskAgain = publishesBranch || gitErr.code !== "remote_tip_changed";
            if (CHANGED_SINCE_REVIEW.has(gitErr.code) && canAskAgain) {
              yield* store
                .returnToPending(latest.item.requestId)
                .pipe(Effect.mapError(mapSqlError));
              const current = yield* runPreflightForStored(latest);
              return yield* askAgain(current.inspection.preflight);
            }
            yield* store
              .finalizeFailedExecution({
                requestId: latest.item.requestId,
                failureCode: gitErr.code,
                fenceId: fence?.fenceId ?? null,
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Worktree publish could not record a failed execution.", {
                    requestId: latest.item.requestId,
                    cause,
                  }),
                ),
                Effect.mapError(
                  () =>
                    new WorktreePublishError({
                      code: "unavailable",
                      reason: boundedWarning(
                        `Publishing failed (${gitErr.message}), and the failure could not be recorded. The request stays executing until recovery settles it.`,
                      ),
                    }),
                ),
              );
            return yield* new WorktreePublishError({
              code: "git_failed",
              reason: gitErr.message,
            });
          }

          // An error here leaves the request executing with its preparing fence for recovery.
          const requestId = latest.item.requestId;
          const settled = yield* store
            .settleExecution({
              requestId,
              revision: null,
              fence,
              outcome: { result: transferredResult(pushAttempt.success, fence) },
            })
            .pipe(Effect.mapError(mapSqlError));
          const current = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
          if (!settled && current!.item.status !== "published") {
            yield* store
              .markFailed({ requestId, failureCode: TAKEOVER_FENCE_NOT_HELD })
              .pipe(Effect.mapError(mapSqlError));
            return yield* new WorktreePublishError({
              code: "conflict",
              reason:
                "The branch was pushed, but its takeover fence could not be verified as held. Ownership was not transferred.",
            });
          }
          return { item: current!.item, stale: false };
        }),
      );
    },
    // A failure or a caller that went away can leave the request executing.
    (effect, { stored }) =>
      Effect.onError(effect, () => recoverRequestLater(stored.item.requestId)),
  );

  const submitPeerRequest: WorktreePublish["Service"]["submitPeerRequest"] = Effect.fn(
    "WorktreePublish.submitPeerRequest",
  )(function* (principal, input) {
    yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));

    const policy = yield* store
      .getLinkPolicy(principal.sessionId)
      .pipe(Effect.mapError(mapSqlError));
    if (policy === null) {
      return yield* new WorktreePublishError({
        code: "denied",
        reason: "This linked environment session is no longer active.",
      });
    }
    if (policy.mode === "deny") {
      return yield* new WorktreePublishError({
        code: "denied",
        reason: "Worktree publish requests are disabled for this linked environment.",
      });
    }

    const requestDigest = computeRequestDigest(input);
    const existing = yield* store
      .findByIdempotencyKey(principal.sessionId, input.clientRequestId)
      .pipe(Effect.mapError(mapSqlError));
    if (existing !== null) {
      if (existing.requestDigest !== requestDigest) {
        return yield* new WorktreePublishError({
          code: "conflict",
          reason: "clientRequestId was already used with different request parameters.",
        });
      }
      return toPeerStatus(existing.item);
    }

    const resolved = yield* resolveThreadAndCheckout(input.threadId, input.checkoutId);
    if (policy.excludedProjectIds.includes(resolved.projectId)) {
      return yield* new WorktreePublishError({
        code: "denied",
        reason: "This project is excluded from worktree publish requests.",
      });
    }

    const limits = yield* store
      .countSessionRateLimits(principal.sessionId, resolved.checkout.checkoutId, input.intent)
      .pipe(Effect.mapError(mapSqlError));
    if (limits.pendingForCheckoutIntent >= 1) {
      return yield* new WorktreePublishError({
        code: "rate_limited",
        reason: "A publish request for this checkout and intent is already pending owner review.",
      });
    }
    if (limits.pendingForSession >= MAX_PENDING_PER_SESSION) {
      return yield* new WorktreePublishError({
        code: "rate_limited",
        reason: "Too many pending worktree publish requests from this linked environment.",
      });
    }
    if (limits.recentHourCount >= MAX_REQUESTS_PER_HOUR) {
      return yield* new WorktreePublishError({
        code: "rate_limited",
        reason: "Hourly worktree publish request limit reached for this linked environment.",
      });
    }

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + PENDING_EXPIRY_MS));

    const stored = yield* store
      .insertRequest({
        sessionId: principal.sessionId,
        requesterLabel: principal.label,
        requesterEnvironmentId: input.requesterEnvironmentId ?? null,
        requesterThreadId: input.requesterThreadId ?? null,
        idempotencyKey: input.clientRequestId,
        requestDigest,
        threadId: resolved.threadId,
        projectId: resolved.projectId,
        checkoutId: resolved.checkout.checkoutId,
        intent: input.intent,
        content: input.content,
        suggestedUntrackedPaths: input.suggestedUntrackedPaths ?? [],
        reason: input.reason,
        policyRevision: policy.revision,
        expiresAt,
      })
      .pipe(Effect.mapError(mapSqlError));

    // Auto-publish evaluation ONLY when environment toggle is ON and link policy allows auto.
    // Under default ask_owner, zero Git commands or remote checks run until the owner opens the card!
    const settings = yield* store.getSettings().pipe(Effect.mapError(mapSqlError));
    const canAttemptAuto =
      settings.autoPublishEnabled &&
      input.intent === "snapshot" &&
      (policy.mode === "auto_clean" || policy.mode === "auto_clean_and_wip");

    if (canAttemptAuto) {
      const preflighted = yield* Effect.result(runPreflightForStored(stored));
      if (preflighted._tag === "Success") {
        const { preflight, defaultBranch } = preflighted.success.inspection;
        yield* store
          .savePreflight({ requestId: stored.item.requestId, preflight })
          .pipe(Effect.ignore);

        const safeCommon =
          preflight.blockers.length === 0 &&
          preflight.existingFence === null &&
          // Only the owner decides for a repository that does not say which branch is its default.
          defaultBranch !== null &&
          !preflight.isDefaultBranch &&
          preflight.secretWarnings.length === 0 &&
          preflight.untrackedCandidates.length === 0 &&
          preflight.omittedFiles.length === 0;

        let autoDecision: "push_branch" | "push_wip_snapshot" | null = null;
        if (safeCommon && !preflight.hasDirtyTracked && preflight.isFastForward) {
          autoDecision = "push_branch";
        } else if (
          safeCommon &&
          policy.mode === "auto_clean_and_wip" &&
          input.content === "commits_and_wip" &&
          preflight.hasDirtyTracked &&
          preflight.remoteVisibility === "private"
        ) {
          autoDecision = "push_wip_snapshot";
        }

        if (autoDecision !== null) {
          const autoOutcome = yield* Effect.result(
            executeApprovedPublish({
              stored,
              decision: autoDecision,
              decidedBy: "policy",
              expectedBindingDigest: preflight.bindingDigest,
              // The policy decides without a card.
              fullListAvailable: true,
              approvedUntrackedPaths: [],
            }),
          );
          if (autoOutcome._tag === "Success") {
            return toPeerStatus(autoOutcome.success.item);
          }
          // If auto-publish failed cleanly, read latest persisted status
          const after = yield* store
            .findById(stored.item.requestId)
            .pipe(Effect.mapError(mapSqlError));
          if (after !== null) return toPeerStatus(after.item);
        }
      }
      // Anything outside the safe auto envelope escalates cleanly to pending owner review.
    }

    return toPeerStatus(stored.item);
  });

  const getPeerStatus: WorktreePublish["Service"]["getPeerStatus"] = Effect.fn(
    "WorktreePublish.getPeerStatus",
  )(function* (principal, requestId, waitMs = 0) {
    yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
    const read = Effect.gen(function* () {
      const found = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
      if (found === null || found.item.sessionId !== principal.sessionId) {
        return yield* new WorktreePublishError({
          code: "not_found",
          reason: "Publish request not found.",
        });
      }
      return found.item;
    });
    const first = yield* read;
    if (first.status !== "pending" && first.status !== "executing") {
      return toPeerStatus(first);
    }
    if (waitMs > 0) {
      const beforeRev = store.currentRevision();
      yield* store.waitForChange(beforeRev, waitMs);
      yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
      return toPeerStatus(yield* read);
    }
    return toPeerStatus(first);
  });

  const cancelPeerRequest: WorktreePublish["Service"]["cancelPeerRequest"] = Effect.fn(
    "WorktreePublish.cancelPeerRequest",
  )(function* (principal, requestId) {
    const found = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
    if (found === null || found.item.sessionId !== principal.sessionId) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "Publish request not found.",
      });
    }
    const updated = yield* store
      .markCancelled(requestId, principal.sessionId)
      .pipe(Effect.mapError(mapSqlError));
    return toPeerStatus((updated ?? found).item);
  });

  const releasePeerTakeover: WorktreePublish["Service"]["releasePeerTakeover"] = Effect.fn(
    "WorktreePublish.releasePeerTakeover",
  )(function* (principal, requestId, input) {
    return yield* fenceGate.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* store
          .findFenceByRequestId(requestId)
          .pipe(Effect.mapError(mapSqlError));
        if (existing === null || existing.holderSessionId !== principal.sessionId) {
          return yield* new WorktreePublishError({
            code: "not_found",
            reason: "Takeover fence not found.",
          });
        }
        const { updated, fence } = yield* store
          .requestFenceRelease({
            requestId,
            holderSessionId: principal.sessionId,
            releaseSha: input.releaseSha,
            expectedGeneration: input.expectedGeneration,
          })
          .pipe(Effect.mapError(mapSqlError));
        if (!updated || fence === null) {
          return yield* new WorktreePublishError({
            code: "conflict",
            reason: "Takeover fence generation changed or is no longer active.",
          });
        }
        return {
          fenceId: fence.fenceId,
          state: fence.state,
          generation: fence.generation,
          releaseSha: fence.releaseSha,
        };
      }),
    );
  });

  const listOwnerRequests: WorktreePublish["Service"]["listOwnerRequests"] = Effect.fn(
    "WorktreePublish.listOwnerRequests",
  )(function* (options) {
    yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
    if (
      options?.afterRevision !== undefined &&
      options.waitMs !== undefined &&
      options.waitMs > 0
    ) {
      yield* store.waitForChange(options.afterRevision, options.waitMs);
      yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
    }
    const items = yield* store.listOwnerRequests().pipe(Effect.mapError(mapSqlError));
    const activeFences = yield* store.listActiveFences().pipe(Effect.mapError(mapSqlError));
    const pendingCount = items.filter((i) => i.status === "pending").length;
    return {
      revision: store.currentRevision(),
      pendingCount,
      items,
      activeFences,
    };
  });

  const getOwnerRequest: WorktreePublish["Service"]["getOwnerRequest"] = Effect.fn(
    "WorktreePublish.getOwnerRequest",
  )(function* (requestId, options) {
    yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
    const found = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
    if (found === null) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "Publish request not found.",
      });
    }
    if (found.item.status === "pending" && (found.item.preflight === null || options?.refresh)) {
      const { inspection } = yield* runPreflightForStored(found);
      const saved = yield* store
        .savePreflight({ requestId, preflight: inspection.preflight })
        .pipe(Effect.mapError(mapSqlError));
      return (saved ?? found).item;
    }
    return found.item;
  });

  /**
   * Lets the owner end a request whose outcome recovery cannot read. Holding the execute gate waits
   * for a push that is still running here, which then settles the request itself.
   */
  const closeInterruptedRequest = Effect.fn("WorktreePublish.closeInterruptedRequest")(
    function* (requestId: string) {
      const latest = yield* store.findById(requestId);
      if (latest?.item.status !== "executing") {
        return yield* new WorktreePublishError({
          code: "conflict",
          reason: `Publish request is already ${latest?.item.status ?? "gone"}.`,
        });
      }
      // A handover's fence stays until the owner reclaims it: the branch may still arrive.
      yield* store.settleExecution({
        requestId,
        revision: latest.item.revision,
        fence: null,
        outcome: { failureCode: WORKTREE_PUBLISH_OUTCOME_UNKNOWN },
      });
      return { item: ((yield* store.findById(requestId)) ?? latest).item, stale: false };
    },
    executeGate.withPermits(1),
    Effect.mapError((error) => (error._tag === "WorktreePublishError" ? error : mapSqlError())),
  );

  const decideOwnerRequest: WorktreePublish["Service"]["decideOwnerRequest"] = Effect.fn(
    "WorktreePublish.decideOwnerRequest",
  )(function* (requestId, input) {
    yield* store.expirePendingRequests().pipe(Effect.mapError(mapSqlError));
    const found = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
    if (found === null) {
      return yield* new WorktreePublishError({
        code: "not_found",
        reason: "Publish request not found.",
      });
    }
    if (input.decision === "deny" && found.item.status === "executing") {
      return yield* closeInterruptedRequest(requestId);
    }
    if (found.item.status !== "pending") {
      return yield* new WorktreePublishError({
        code: "conflict",
        reason: `Publish request is already ${found.item.status}.`,
      });
    }
    if (input.decision === "deny") {
      const denied = yield* store
        .markDenied({
          requestId,
          denyReason: input.denyReason?.trim() ? input.denyReason.trim() : null,
        })
        .pipe(Effect.mapError(mapSqlError));
      return { item: (denied ?? found).item, stale: false };
    }
    return yield* executeApprovedPublish({
      stored: found,
      decision: input.decision,
      decidedBy: "owner",
      expectedBindingDigest: input.expectedBindingDigest,
      fullListAvailable: input.fullListAvailable === true,
      approvedUntrackedPaths: input.approvedUntrackedPaths ?? [],
    });
  });

  const getOwnerPolicy: WorktreePublish["Service"]["getOwnerPolicy"] = Effect.fn(
    "WorktreePublish.getOwnerPolicy",
  )(function* () {
    const settings = yield* store.getSettings();
    const policies = yield* store.listLinkPolicies();
    const activeFences = yield* store.listActiveFences();
    return {
      autoPublishEnabled: settings.autoPublishEnabled,
      settingsRevision: settings.revision,
      policies,
      activeFences,
    };
  }, Effect.mapError(mapSqlError));

  const updateOwnerPolicy: WorktreePublish["Service"]["updateOwnerPolicy"] = Effect.fn(
    "WorktreePublish.updateOwnerPolicy",
  )(function* (input) {
    if (input.kind === "environment") {
      const status = yield* store
        .updateSettings({
          autoPublishEnabled: input.autoPublishEnabled,
          expectedRevision: input.expectedRevision,
        })
        .pipe(Effect.mapError(mapSqlError));
      if (status === "conflict") {
        return yield* new WorktreePublishError({
          code: "conflict",
          reason: "Worktree publish settings changed. Refresh and try again.",
        });
      }
      if (status === "unavailable") {
        return yield* new WorktreePublishError({
          code: "unavailable",
          reason: "Worktree publish settings are unavailable.",
        });
      }
    } else {
      const status = yield* store
        .updateLinkPolicy({
          sessionId: input.sessionId,
          mode: input.mode,
          excludedProjectIds: input.excludedProjectIds,
          expectedRevision: input.expectedRevision,
        })
        .pipe(Effect.mapError(mapSqlError));
      if (status === "inactive_link") {
        return yield* new WorktreePublishError({
          code: "not_found",
          reason: "This inbound peer link is no longer active.",
        });
      }
      if (status === "conflict") {
        return yield* new WorktreePublishError({
          code: "conflict",
          reason: "Worktree publish policy changed. Refresh and try again.",
        });
      }
      if (status === "unavailable") {
        return yield* new WorktreePublishError({
          code: "unavailable",
          reason: "Worktree publish policies are unavailable.",
        });
      }
    }
    return yield* getOwnerPolicy();
  });

  const updateLocalBranchAfterReclaim = Effect.fn("WorktreePublish.updateLocalBranchAfterReclaim")(
    function* (reserved: WorktreeTakeoverFence, fastForward: boolean) {
      const skipped = { fastForwarded: false, localDiverged: false, warning: null };
      const request = yield* store.findById(reserved.requestId).pipe(Effect.mapError(mapSqlError));
      if (request === null) return skipped;
      const resolved = yield* Effect.result(
        resolveThreadAndCheckout(request.item.threadId, request.item.checkoutId),
      );
      if (resolved._tag === "Failure") return skipped;
      return yield* Effect.tryPromise({
        try: () =>
          reclaimFastForwardLocalBranch({
            root: resolved.success.checkout.root,
            branch: reserved.branch,
            handoffSha: reserved.handoffSha,
            releaseSha: reserved.releaseSha,
            destinationFingerprint: request.destinationFingerprint,
            fastForward,
          }),
        catch: (cause) =>
          new WorktreePublishError({
            code: "git_failed",
            reason:
              cause instanceof Error
                ? cause.message
                : "Failed to fast-forward branch during reclaim.",
          }),
      });
    },
  );

  const reclaimOwnerTakeover: WorktreePublish["Service"]["reclaimOwnerTakeover"] = Effect.fn(
    "WorktreePublish.reclaimOwnerTakeover",
  )(function* (fenceId, input) {
    return yield* executeGate.withPermits(1)(
      Effect.gen(function* () {
        // Validate and reserve the generation before any Git command runs. A stale or
        // raced reclaim fails here with Git and the fence untouched; once reserved, a
        // racing holder release fails its own generation check.
        const { prior, fence } = yield* fenceGate.withPermits(1)(
          Effect.gen(function* () {
            const existing = yield* store.findFenceById(fenceId).pipe(Effect.mapError(mapSqlError));
            if (existing === null) {
              return yield* new WorktreePublishError({
                code: "not_found",
                reason: "Takeover fence not found.",
              });
            }
            if (
              input.expectedGeneration !== undefined &&
              existing.generation !== input.expectedGeneration
            ) {
              return yield* new WorktreePublishError({
                code: "conflict",
                reason: "Takeover fence changed or is already reclaimed.",
              });
            }
            const reserved = yield* store
              .reclaimFence(fenceId, existing.generation)
              .pipe(Effect.mapError(mapSqlError));
            if (!reserved.updated || reserved.fence === null) {
              return yield* new WorktreePublishError({
                code: "conflict",
                reason: "Takeover fence changed or is already reclaimed.",
              });
            }
            return { prior: existing, fence: reserved.fence };
          }),
        );

        // Ownership is reclaimed. The local update uses the handoff and release commits
        // recorded at the reserved generation; its failure is reported, not rolled back.
        const local = yield* Effect.result(
          updateLocalBranchAfterReclaim(prior, input.fastForward === true),
        );
        if (local._tag === "Failure") {
          return {
            fence,
            fastForwarded: false,
            localDiverged: false,
            warning: boundedWarning(
              `Ownership was reclaimed, but the local branch was not updated: ${local.failure.reason}`,
            ),
          };
        }
        return { fence, ...local.success };
      }),
    );
  });

  const checkBranchFenced: WorktreePublish["Service"]["checkBranchFenced"] = Effect.fn(
    "WorktreePublish.checkBranchFenced",
  )(function* (worktreeRoot, branch) {
    const digest = yield* Effect.tryPromise({
      try: () => computeCommonDirDigest(worktreeRoot),
      catch: fenceStateUnavailable,
    });
    if (digest === null) return yield* fenceStateUnavailable();
    const branchRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
    return yield* store
      .findActiveFenceForBranch(digest, branchRef)
      .pipe(Effect.mapError(fenceStateUnavailable));
  });

  /**
   * Settles one request left executing. Fence evidence is read before anything is published.
   * A storage failure, or a branch push whose remote cannot be read, is returned so the
   * request stays executing with its fence for the next attempt instead of being reported
   * failed or with guessed ownership.
   */
  const reconcileExecutingRequest = Effect.fn("WorktreePublish.reconcileExecutingRequest")(
    function* (stored: StoredWorktreePublishRequest) {
      const requestId = stored.item.requestId;
      if (stored.scratchPath !== null) {
        yield* Effect.tryPromise({
          try: () => removeExactScratchPath(stored.scratchPath!),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
      const fence = yield* store.findFenceByRequestId(requestId).pipe(Effect.mapError(mapSqlError));
      // Reading the remote takes time, and another server on this database can end the request or
      // reclaim the branch meanwhile. Its decision then stands.
      const settle = Effect.fn("WorktreePublish.settleRecovered")(
        function* (
          outcome: { readonly result: WorktreePublishResult } | { readonly failureCode: string },
        ) {
          const { revision } = stored.item;
          if (yield* store.settleExecution({ requestId, revision, fence, outcome })) return;
          const current = yield* store.findById(requestId);
          const status = current?.item.status ?? "gone";
          yield* Effect.logInfo("WorktreePublish recovery found a request that moved on", {
            requestId,
            status,
            fence: (yield* store.findFenceByRequestId(requestId))?.state ?? null,
          });
          if (status === "executing") {
            return yield* new WorktreePublishError({
              code: "conflict",
              reason: "The request or its takeover fence changed while recovery read the remote.",
            });
          }
        },
        Effect.mapError((error) => (error._tag === "WorktreePublishError" ? error : mapSqlError())),
      );
      const { sentSnapshot } = stored;
      const isSnapshot = stored.item.decision === "push_wip_snapshot";
      // Settle the push if the remote already has the branch's pinned commit or the snapshot. An
      // older server recorded no snapshot, or no destination; what it sent stays unknown.
      const pf = stored.item.preflight;
      const failureCode =
        isSnapshot && sentSnapshot === null
          ? "interrupted_during_publish"
          : WORKTREE_PUBLISH_OUTCOME_UNKNOWN;
      if (
        (!isSnapshot || sentSnapshot) &&
        stored.destinationFingerprint !== null &&
        pf !== null &&
        pf.remoteName !== null &&
        pf.branch !== null &&
        pf.headSha !== null
      ) {
        const remoteUnknown = (detail: string) =>
          new WorktreePublishError({
            code: "unavailable",
            reason: boundedWarning(
              `The outcome of publishing '${pf.branch}' is still unknown: ${detail}`,
            ),
          });
        const resolved = yield* resolveThreadAndCheckout(
          stored.item.threadId,
          stored.item.checkoutId,
        ).pipe(Effect.mapError((error) => remoteUnknown(error.reason)));
        const remote = yield* Effect.promise(() =>
          readEarlierPush({
            root: resolved.checkout.root,
            remoteName: pf.remoteName!,
            destinationFingerprint: stored.destinationFingerprint,
            branch: pf.branch!,
            headSha: pf.headSha!,
            reviewedCommits: pf.unpushedSubjects,
            sha: sentSnapshot?.sha ?? pf.headSha!,
            fullRef: sentSnapshot?.ref ?? `refs/heads/${pf.branch!}`,
            expectedTip: sentSnapshot ? null : pf.remoteTipSha,
          }),
        );
        if (remote === "unknown") {
          return yield* remoteUnknown(
            "the remote branch could not be read, or nothing proves the remote still pushes where it did.",
          );
        }
        const warning = remote.mayHoldMore ? { mayHoldUnreviewedCommits: true } : {};
        if (remote.arrived && sentSnapshot) {
          return yield* settle({ result: { ...sentSnapshot, ...warning } });
        }
        if (remote.arrived) {
          // A takeover counts as transferred only with its own fence, held at the pushed commit.
          // Without that evidence the push stands, but ownership stays.
          if (stored.item.decision === "hand_over") {
            if (fence === null) return yield* settle({ failureCode: TAKEOVER_FENCE_MISSING });
            const held = fence.state === "held" && fence.handoffSha === pf.headSha;
            if (fence.state !== "preparing" && !held) {
              return yield* settle({ failureCode: TAKEOVER_FENCE_NOT_HELD });
            }
          }
          const repoFp = yield* Effect.tryPromise({
            try: (signal) => {
              const git = makeBoundedGit(performance.now() + 10_000, signal, 5_000);
              return repositoryFingerprint(git, resolved.checkout.root);
            },
            catch: () => null,
          }).pipe(Effect.orElseSucceed(() => null));
          const publishedAt = DateTime.formatIso(yield* DateTime.now);
          const result: WorktreePublishResult = {
            repository: repoFp ?? pf.checkoutId,
            remoteName: pf.remoteName,
            remoteDisplay: pf.remoteDisplay ?? pf.remoteName,
            ref: `refs/heads/${pf.branch}`,
            branch: pf.branch,
            sha: pf.headSha,
            baseCommit: pf.headSha,
            stagedCommit: null,
            workingCommit: null,
            mode: "branch",
            ownership: "origin",
            omissionCounts: [],
            includedUntrackedCount: 0,
            publishedAt,
            fenceId: null,
            fenceGeneration: null,
            ...warning,
          };
          return yield* settle({ result: transferredResult(result, fence) });
        }
      }
      // Nothing was sent, or nothing can tell any more: the branch lacks the commit now, but may
      // have held it before it moved on, or may still get it from a push that outlived its server.
      // A handover's fence therefore stays until the owner reclaims it.
      yield* settle({ failureCode });
    },
  );

  /** Settles one request left executing. */
  const settleRequest = Effect.fn("WorktreePublish.settleRequest")(
    function* (requestId: string) {
      const stored = yield* store.findById(requestId).pipe(Effect.mapError(mapSqlError));
      if (stored?.item.status === "executing") yield* reconcileExecutingRequest(stored);
    },
    // Holding the execute gate keeps an execution still running in this process from being
    // mistaken for an interrupted one.
    executeGate.withPermits(1),
    (effect, requestId) =>
      Effect.tapCause(effect, (cause) =>
        Effect.logWarning("WorktreePublish left an interrupted request executing", {
          requestId,
          cause,
        }),
      ),
  );

  /** Settles every request left executing and returns how many remain. Each one waits on its own. */
  const settleExecuting = Effect.fn("WorktreePublish.settleExecuting")(function* () {
    let unresolved = 0;
    for (const requestId of yield* store
      .listExecutingRequestIds()
      .pipe(Effect.mapError(mapSqlError))) {
      if (Exit.isSuccess(yield* Effect.exit(settleRequest(requestId)))) continue;
      unresolved += 1;
      yield* recoverRequestLater(requestId);
    }
    return unresolved;
  });

  /** Tries again without waiting for a restart. Only a new call with the same key starts the wait again. */
  const recoverLater = <A>(key: string, settle: Effect.Effect<A, WorktreePublishError>) =>
    FiberMap.run(
      recovery,
      key,
      settle.pipe(Effect.retry(RECOVERY_RETRY), Effect.delay(RECOVERY_DELAY), Effect.ignore),
    );
  const recoverRequestLater = (requestId: string) =>
    recoverLater(requestId, settleRequest(requestId));

  const reconcileInterrupted: WorktreePublish["Service"]["reconcileInterrupted"] = Effect.fn(
    "WorktreePublish.reconcileInterrupted",
  )(function* () {
    const unresolved = yield* settleExecuting().pipe(
      Effect.onError(() => recoverLater("every request", settleExecuting())),
    );
    if (unresolved > 0) {
      return yield* new WorktreePublishError({
        code: "unavailable",
        reason: `${unresolved} interrupted worktree publish request(s) could not be reconciled and remain executing.`,
      });
    }
  });

  return WorktreePublish.of({
    submitPeerRequest,
    getPeerStatus,
    cancelPeerRequest,
    releasePeerTakeover,
    listOwnerRequests,
    getOwnerRequest,
    decideOwnerRequest,
    getOwnerPolicy,
    updateOwnerPolicy,
    reclaimOwnerTakeover,
    checkBranchFenced,
    reconcileInterrupted,
  });
});

export const layer = Layer.effect(WorktreePublish, make);
