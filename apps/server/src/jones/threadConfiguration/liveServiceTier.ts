import type { LiveCodexServiceTierInput } from "@t3tools/contracts/jones/threadSelfConfiguration";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";

const withoutTier = (selection: ModelSelection): ModelSelection => ({
  ...selection,
  options: selection.options?.filter(({ id }) => id !== "serviceTier" && id !== "fastMode") ?? [],
});

export function liveTierTarget(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerThreads">,
  input: LiveCodexServiceTierInput,
) {
  const { thread, runs, providerThreads } = projection;
  const run = runs.find(({ id }) => id === input.runId);
  const provider = providerThreads.find(({ id }) => id === run?.providerThreadId);
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    run?.status !== "running" ||
    run.activeAttemptId !== input.attemptId ||
    provider?.driver !== "codex" ||
    provider.providerSessionId === null ||
    provider.runtimeIdentity?.runtimeGeneration !== input.runtimeGeneration ||
    getCodexServiceTierOptionValue(thread.modelSelection) !== input.serviceTier ||
    !modelSelectionsEqual(withoutTier(thread.modelSelection), withoutTier(run.modelSelection))
  )
    return null;
  return { run, provider, providerSessionId: provider.providerSessionId, thread };
}
