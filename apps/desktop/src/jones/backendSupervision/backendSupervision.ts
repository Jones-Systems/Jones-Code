// Supervision policy for a desktop backend child: when a readiness timeout restarts it, when a
// database migration counts as stalled, and when a ready run has lasted long enough to forgive
// earlier crashes. The manager owns the child and applies these decisions; nothing here touches
// a process.
import type { DatabaseMigrationProgress } from "@t3tools/contracts";

/** A run must stay ready this long before a later crash starts the restart count again. */
export const BACKEND_STABLE_READINESS_WINDOW_MS = 60_000;
/**
 * A migration with no new progress for this long is reported. It is never stopped. One step of a
 * large database can run silently for over ten minutes, so the limit stays generous.
 */
export const MIGRATION_STALL_LIMIT_MS = 15 * 60_000;

/** The exit reason recorded when supervision stops a run that never became ready. */
export const READINESS_TIMEOUT_EXIT_REASON = "did not become ready in time";
export const READINESS_TIMEOUT_REPORT = "The server started but did not become ready in time.";

export type ReadinessFailureAction = "wait" | "restart";

export type ReadinessFailureDecision =
  /** The server is migrating and still making progress. */
  | { readonly _tag: "AwaitMigration" }
  /** Report and keep the run: stopping a migration partway can be unsafe. */
  | { readonly _tag: "MigrationStalled"; readonly report: string }
  /** Report, then stop this run so the manager's restart path replaces it. */
  | { readonly _tag: "Restart"; readonly report: string }
  /** Report and keep the run, so a late readiness still recovers without another restart. */
  | { readonly _tag: "ReportAndWait"; readonly report: string };

export interface ReadinessFailureInput {
  readonly migrating: boolean;
  readonly nowMs: number;
  /** When the run started or last showed new migration progress. */
  readonly lastMigrationActivityMs: number;
  /** Restarts already counted since the last stable readiness. */
  readonly restartAttempt: number;
  readonly restartLimit: number;
  /** False for a run the manager cannot restart, such as a consuming cold start. */
  readonly restartable: boolean;
  readonly migrationStallLimitMs?: number;
}

const minutes = (ms: number) => {
  const value = Math.round(ms / 60_000);
  return value === 1 ? "1 minute" : `${value} minutes`;
};

export function decideReadinessFailure(input: ReadinessFailureInput): ReadinessFailureDecision {
  if (input.migrating) {
    const limit = input.migrationStallLimitMs ?? MIGRATION_STALL_LIMIT_MS;
    if (input.nowMs - input.lastMigrationActivityMs < limit) return { _tag: "AwaitMigration" };
    return {
      _tag: "MigrationStalled",
      report: `The database upgrade has shown no progress for ${minutes(limit)}. It is still running, because stopping an upgrade partway can be unsafe.`,
    };
  }
  if (!input.restartable) return { _tag: "ReportAndWait", report: READINESS_TIMEOUT_REPORT };
  if (input.restartAttempt >= input.restartLimit) {
    return {
      _tag: "ReportAndWait",
      report: `The server did not become ready after ${input.restartAttempt} restarts.`,
    };
  }
  return { _tag: "Restart", report: READINESS_TIMEOUT_REPORT };
}

export const readinessFailureAction = (
  decision: ReadinessFailureDecision,
): ReadinessFailureAction => (decision._tag === "Restart" ? "restart" : "wait");

/** New migration output counts as progress only when the parsed step changes. */
export function migrationProgressAdvanced(
  previous: DatabaseMigrationProgress | null,
  next: DatabaseMigrationProgress | null,
): boolean {
  if (previous === null || next === null) return previous !== next;
  return previous.current !== next.current || previous.total !== next.total;
}

export interface RunEndInput {
  readonly restartAttempt: number;
  /** When this run became ready, if it did. */
  readonly readySinceMs: number | undefined;
  readonly nowMs: number;
  readonly stableWindowMs?: number;
}

/** A run that stayed ready through the stability window forgives earlier restarts. */
export function restartAttemptAfterRunEnd(input: RunEndInput): number {
  if (input.readySinceMs === undefined) return input.restartAttempt;
  const window = input.stableWindowMs ?? BACKEND_STABLE_READINESS_WINDOW_MS;
  return input.nowMs - input.readySinceMs >= window ? 0 : input.restartAttempt;
}
