import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestRootProviderFailureItem,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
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

// The error item outlives outbox pruning. Missing or cyclic history cannot prove a
// fresh budget. Neither elapsed time nor an intervening server restart resets it.
export function silenceBudgetAvailable(
  source: OrchestrationV2Run,
  runs: readonly OrchestrationV2Run[],
  items: readonly OrchestrationV2TurnItem[],
) {
  if (!isConfirmedSilence(latestRootProviderFailureItem(source, items)?.failure.code)) return false;
  if (
    runs.some(
      (run) =>
        run.id !== source.id &&
        (run.restartContinuationOfRunId === source.id ||
          (run.status !== "queued" && !cancelledBeforeStart(run) && runRanAfter(run, source))),
    )
  )
    return false;
  const byId = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<RunId>([source.id]);
  let parent = source.restartContinuationOfRunId;
  while (parent !== undefined) {
    const run = byId.get(parent);
    if (!run || seen.has(parent) || isSilenceFailure(run, items)) return false;
    seen.add(parent);
    parent = run.restartContinuationOfRunId;
  }
  return true;
}

export const silenceCommandId = (runId: RunId) =>
  CommandId.make(`command:silence-continuation:${runId}`);

export function silenceEffect(run: OrchestrationV2Run): PendingOrchestrationEffectV2 {
  return {
    id: `effect:restart-continuation:${run.id}`,
    commandId: silenceCommandId(run.id),
    threadId: run.threadId,
    request: {
      type: "provider-runtime.continue",
      sourceRunId: run.id,
      continueWithoutPreference: true,
    },
  };
}
