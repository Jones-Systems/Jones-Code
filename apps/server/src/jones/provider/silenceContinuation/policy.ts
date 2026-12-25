import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  latestRootProviderFailureItem,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import type * as DateTime from "effect/DateTime";
import { cancelledBeforeStart } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import type { PendingOrchestrationEffectV2 } from "../../../orchestration-v2/EffectOutboxEnqueue.ts";

const confirmed = new Set([
  "codex_silence_stop_confirmed",
  "claude_silence_stop_confirmed",
  "acp_silence_stop_confirmed",
]);
export const isConfirmedSilence = (code: string | null | undefined) =>
  code != null && confirmed.has(code);

export function isSilenceFailure(
  run: OrchestrationV2Run,
  items: readonly OrchestrationV2TurnItem[],
) {
  const code = latestRootProviderFailureItem(run, items)?.failure.code;
  return (
    isConfirmedSilence(code) ||
    code === "codex_turn_silent" ||
    code === "claude_request_unanswered" ||
    code === "acp_prompt_silent"
  );
}

/** Waits before each automatic continuation after an outage; their number is the limit. */
export const OUTAGE_CONTINUATION_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

const LOST_CONNECTION = "api_connection_lost";
const outageCodes = new Set([
  "api_error_408",
  "api_error_500",
  "api_error_502",
  "api_error_503",
  "api_error_504",
  "api_error_529",
  LOST_CONNECTION,
]);

/**
 * A lost connection leaves no HTTP status, so the turn's result alone looks like any other API
 * error. The CLI's last unresolved retry says the request got no response.
 */
export function withLostConnection(
  failure: OrchestrationV2ProviderFailure,
  unresolvedRetry: OrchestrationV2ProviderFailure | undefined,
): OrchestrationV2ProviderFailure {
  return unresolvedRetry?.class === "transport_error" &&
    (failure.code === "api_error" ||
      (failure.class === "transport_error" && failure.code === unresolvedRetry.code))
    ? { ...failure, class: "provider_error", code: LOST_CONNECTION }
    : failure;
}

/** Claude ended the turn because its API was temporarily unavailable. */
const isOutage = (failure: OrchestrationV2ProviderFailure) =>
  failure.class === "provider_error" && failure.code !== null && outageCodes.has(failure.code);

export function isOutageFailure(
  run: OrchestrationV2Run,
  items: readonly OrchestrationV2TurnItem[],
) {
  const item = latestRootProviderFailureItem(run, items);
  return item !== null && isOutage(item.failure);
}

/** A failed turn whose end is proven and whose cause can pass by itself. */
export function isRecoverableTerminal(
  terminal: Pick<
    Extract<ProviderAdapterEvent, { readonly type: "turn.terminal"; readonly status: "failed" }>,
    "evidenceKind" | "failure" | "promptDropped"
  >,
) {
  if (terminal.promptDropped === true) return false;
  return terminal.evidenceKind === "local_failure"
    ? isConfirmedSilence(terminal.failure.code)
    : terminal.evidenceKind === "provider_result" && isOutage(terminal.failure);
}

/**
 * The wait before this failed run may continue, or undefined when it must stay stopped.
 * The error item outlives outbox pruning. Missing or cyclic history cannot prove a fresh
 * budget. Neither elapsed time nor an intervening server restart resets it.
 */
export function failedTurnContinuationDelayMs(
  source: OrchestrationV2Run,
  runs: readonly OrchestrationV2Run[],
  items: readonly OrchestrationV2TurnItem[],
): number | undefined {
  const outage = isOutageFailure(source, items);
  if (!outage && !isConfirmedSilence(latestRootProviderFailureItem(source, items)?.failure.code))
    return;
  if (
    runs.some(
      (run) =>
        run.id !== source.id &&
        (run.restartContinuationOfRunId === source.id ||
          (run.status !== "queued" && !cancelledBeforeStart(run) && runRanAfter(run, source))),
    )
  )
    return;
  const byId = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<RunId>([source.id]);
  let earlierOutages = 0;
  let parent = source.restartContinuationOfRunId;
  while (parent !== undefined) {
    const run = byId.get(parent);
    if (!run || seen.has(parent)) return;
    if (!outage && isSilenceFailure(run, items)) return;
    if (isOutageFailure(run, items)) earlierOutages += 1;
    seen.add(parent);
    parent = run.restartContinuationOfRunId;
  }
  return outage ? OUTAGE_CONTINUATION_DELAYS_MS[earlierOutages] : 0;
}

export const silenceCommandId = (runId: RunId) =>
  CommandId.make(`command:silence-continuation:${runId}`);

export function silenceEffect(
  run: OrchestrationV2Run,
  availableAt?: DateTime.Utc,
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:restart-continuation:${run.id}`,
    commandId: silenceCommandId(run.id),
    threadId: run.threadId,
    request: {
      type: "provider-runtime.continue",
      sourceRunId: run.id,
      continueWithoutPreference: true,
    },
    ...(availableAt === undefined ? {} : { availableAt }),
  };
}
