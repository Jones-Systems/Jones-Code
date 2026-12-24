// Supervision policy for a desktop backend child: when a readiness timeout restarts it, when a
// database migration counts as stalled, and when a ready run has lasted long enough to forgive
// earlier crashes. The manager owns the child and applies these decisions; nothing here touches
// a process.
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";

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
  /** Report, then stop this silent run so the manager's restart path replaces it. */
  | { readonly _tag: "Restart"; readonly report: string }
  /** Report and keep the run: it is still producing output, or restarts are exhausted. */
  | { readonly _tag: "ReportAndWait"; readonly report: string };

export interface ReadinessFailureInput {
  readonly migrating: boolean;
  readonly nowMs: number;
  /** When the run started, or migrations last started, advanced or finished. */
  readonly lastMigrationActivityMs: number;
  /** When the run started or last wrote stdout or stderr. */
  readonly lastOutputMs: number;
  /** The readiness wait that just expired. */
  readonly readinessWindowMs: number;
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
  // A slow start that keeps logging, or just finished migrating, is still working. Only a run
  // silent for the whole expired window counts as hung.
  const silentFor = input.nowMs - Math.max(input.lastOutputMs, input.lastMigrationActivityMs);
  if (!input.restartable || silentFor < input.readinessWindowMs)
    return { _tag: "ReportAndWait", report: READINESS_TIMEOUT_REPORT };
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

export interface MigrationState {
  readonly running: boolean;
  readonly progress: DatabaseMigrationProgress | null;
}

/** Migration activity: migrations starting or finishing, or the parsed step changing. */
export function migrationActivity(previous: MigrationState, next: MigrationState): boolean {
  if (previous.running !== next.running) return true;
  if (previous.progress === null || next.progress === null)
    return previous.progress !== next.progress;
  return (
    previous.progress.current !== next.progress.current ||
    previous.progress.total !== next.progress.total
  );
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
