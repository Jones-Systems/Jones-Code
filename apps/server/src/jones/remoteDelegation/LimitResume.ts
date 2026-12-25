import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../../orchestration-v2/usageLimitRecovery.ts";

/**
 * Whether this server will start a linked task's failed run again once its usage limit resets.
 * Reads what its recovery sweep reads, so a resume it has not armed yet counts too.
 */
export const make = (projections: Pick<ProjectionStoreV2Shape, "getLimitRecoveryCandidates">) =>
  Effect.fn("RemoteDelegation.limitResumePlanned")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    autoResume: boolean,
  ) {
    if (run.status !== "failed") return false;
    const now = yield* DateTime.now;
    const [limited] = yield* projections.getLimitRecoveryCandidates({
      threadId,
      now,
      autoResume,
      snooze: false,
      includePendingResumes: true,
    });
    if (limited?.latestRunId !== run.id) return false;
    const { limitRecovery: armed, usageLimitResetAt } = limited;
    if (armed?.autoResume && armed.runId === run.id && armed.resetAt === usageLimitResetAt)
      return true;
    const next = limitRecoveryCommand(limited, autoResume, DateTime.toEpochMillis(now));
    return next?.type === "thread.metadata.update" && next.limitRecovery?.autoResume === true;
  });
