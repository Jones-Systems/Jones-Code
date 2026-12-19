import { mSource, msg } from "gt-react";

import {
  getProviderUpdateRunOutcome,
  type ProviderUpdateRun,
  type ProviderUpdateRunOutcome,
} from "~/components/ProviderUpdateLaunchNotification.logic";
import type { MessageResolver } from "~/i18n/messages";

/**
 * Update everything reports unverified and interrupted provider installs as failures, with a line
 * naming the machine and provider instance, so none of them reads as a completed update.
 */
export function jonesProviderRunOutcomes(
  runs: ReadonlyArray<ProviderUpdateRun>,
  resolve: MessageResolver = mSource,
): ProviderUpdateRunOutcome[] {
  return runs.map((run) => {
    const outcome = getProviderUpdateRunOutcome(run, resolve);
    if (outcome.status === "updated" || outcome.status === "failed") return outcome;
    return {
      status: "failed",
      line:
        outcome.status === "unchanged"
          ? outcome.line
          : `${run.machineLabel} · ${run.instanceId}: ${resolve(msg("Provider update interrupted"))}`,
    };
  });
}

/** Every failed provider line for one machine, instead of only the first. */
export function jonesMachineProviderFailure(
  outcomes: ReadonlyArray<ProviderUpdateRunOutcome>,
): string | null {
  const lines = outcomes.flatMap((outcome) => (outcome.status === "failed" ? [outcome.line] : []));
  return lines.length === 0 ? null : lines.join("\n");
}
