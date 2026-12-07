import type { DispatcherFailureKind } from "@t3tools/client-runtime/jones/dispatcher";

export interface DispatcherAlertSnapshot {
  readonly kind: DispatcherFailureKind | "unavailable";
  readonly key: string;
}

export interface DispatcherAlertCursor {
  readonly failure: DispatcherAlertSnapshot | null;
  readonly failedRunKeys: ReadonlySet<string>;
}

export function observeDispatcherAlert(
  previous: DispatcherAlertCursor | undefined,
  failure: DispatcherAlertSnapshot | null,
): { readonly cursor: DispatcherAlertCursor; readonly notify: boolean } {
  const failedRunKeys = previous?.failedRunKeys ?? new Set<string>();
  const newFailedRun = failure?.kind === "run_failed" && !failedRunKeys.has(failure.key);
  return {
    cursor: {
      failure,
      failedRunKeys: newFailedRun ? new Set([...failedRunKeys, failure.key]) : failedRunKeys,
    },
    notify:
      !!previous &&
      !!failure &&
      (previous.failure?.key !== failure.key || previous.failure.kind !== failure.kind) &&
      (failure.kind !== "run_failed" || newFailedRun),
  };
}
