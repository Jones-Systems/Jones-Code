import {
  countUpdatedProviders,
  getProviderUpdatedDescription,
  getProviderUpdateRunOutcome as getUpstreamProviderUpdateRunOutcome,
  type ProviderUpdateRun,
  type ProviderUpdateRunOutcome,
} from "@t3tools/client-runtime/provider-update-all";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export type JonesProviderUpdateRunOutcome =
  | ProviderUpdateRunOutcome
  | { readonly status: "unchanged"; readonly line: string };

function dedupeProvidersByInstanceId<T extends ServerProvider>(providers: ReadonlyArray<T>): T[] {
  const latestProviderByInstanceId = new Map<ProviderInstanceId, T>();
  for (const provider of providers) {
    const current = latestProviderByInstanceId.get(provider.instanceId);
    if (!current || provider.checkedAt.localeCompare(current.checkedAt) >= 0) {
      latestProviderByInstanceId.set(provider.instanceId, provider);
    }
  }
  return [...latestProviderByInstanceId.values()];
}

/**
 * Resolves a single provider update run using the freshest instance snapshot and distinguishing
 * unverified ("unchanged") outcomes from hard failures for Jones update notices and controllers.
 */
export function getJonesProviderUpdateRunOutcome(
  run: ProviderUpdateRun,
  resolve: MessageResolver = mSource,
): JonesProviderUpdateRunOutcome {
  if (run.result._tag !== "Success") {
    return getUpstreamProviderUpdateRunOutcome(run, resolve);
  }
  const deduped = dedupeProvidersByInstanceId(run.result.value.providers);
  const provider = deduped.find((candidate) => candidate.instanceId === run.instanceId);
  if (provider?.updateState?.status === "unchanged") {
    const label = `${run.machineLabel} · ${PROVIDER_DISPLAY_NAMES[run.driver] ?? run.driver}`;
    return {
      status: "unchanged",
      line: `${label}: ${provider.updateState.message ?? resolve(msg("Provider update did not finish."))}`,
    };
  }
  return getUpstreamProviderUpdateRunOutcome(
    { ...run, result: AsyncResult.success({ providers: deduped }) },
    resolve,
  );
}

export function getJonesProviderUpdateRunToastView(
  runs: ReadonlyArray<ProviderUpdateRun>,
  resolve: MessageResolver = mSource,
): {
  readonly type: "success" | "error" | "warning";
  readonly title: string;
  readonly description: string;
} | null {
  const settled = runs
    .map((run) => getJonesProviderUpdateRunOutcome(run, resolve))
    .filter((outcome) => outcome.status !== "interrupted");
  if (settled.length === 0) {
    return null;
  }
  const failureLines = settled.flatMap((outcome) =>
    outcome.status === "failed" ? [outcome.line] : [],
  );
  const successMessages = [
    ...new Set(
      settled.flatMap((outcome) =>
        outcome.status === "updated" && outcome.message ? [outcome.message] : [],
      ),
    ),
  ];
  const unverifiedLines = settled.flatMap((outcome) =>
    outcome.status === "unchanged" ? [outcome.line] : [],
  );
  if (failureLines.length === 0 && unverifiedLines.length > 0) {
    return {
      type: "warning",
      title:
        settled.length === 1
          ? resolve(msg("Provider update could not be verified"))
          : resolve(
              msg`${{ unverified: unverifiedLines.length }} of ${{ total: settled.length }} provider updates could not be verified`,
            ),
      description: [...unverifiedLines, ...successMessages].join("\n"),
    };
  }
  if (failureLines.length === 0) {
    const count = countUpdatedProviders(
      settled.filter(
        (outcome): outcome is Extract<ProviderUpdateRunOutcome, { readonly status: "updated" }> =>
          outcome.status === "updated",
      ),
    );
    return {
      type: "success",
      title:
        count === 1
          ? resolve(msg("Provider updated"))
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} providers updated`,
                  other: part`${{ count }} providers updated`,
                },
              )}`,
            ),
      description: successMessages.join("\n") || getProviderUpdatedDescription(count, resolve),
    };
  }
  return {
    type: "error",
    title:
      failureLines.length < settled.length
        ? resolve(
            msg`${plural(
              { total: settled.length },
              {
                one: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} provider updates failed`,
                other: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} provider updates failed`,
              },
            )}`,
          )
        : settled.length === 1
          ? resolve(msg("Provider update failed"))
          : resolve(msg("Provider updates failed")),
    description: [...failureLines, ...unverifiedLines, ...successMessages].join("\n"),
  };
}

/**
 * Update everything reports unverified and interrupted provider installs as failures, with a line
 * naming the machine and provider instance, so none of them reads as a completed update.
 */
export function jonesProviderRunOutcomes(
  runs: ReadonlyArray<ProviderUpdateRun>,
  resolve: MessageResolver = mSource,
): ProviderUpdateRunOutcome[] {
  return runs.map((run) => {
    const outcome = getJonesProviderUpdateRunOutcome(run, resolve);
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
