import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export interface CodexFailoverCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly accountDigest?: string | undefined;
  readonly enabled: boolean;
  readonly projectEnabled: boolean;
  readonly continuationKey: string | null;
}

// A deterministic proposal list, not start admission. The caller must revalidate
// live configuration, continuation ownership and model/options before dispatch.
export function codexFailoverSelections(input: {
  readonly selection: ModelSelection;
  readonly source: Pick<CodexFailoverCandidate, "driver" | "continuationKey" | "accountDigest">;
  readonly candidates: ReadonlyArray<CodexFailoverCandidate>;
  readonly visited: ReadonlySet<ProviderInstanceId>;
}): ReadonlyArray<ModelSelection> {
  const continuationKey = input.source.continuationKey;
  if (input.source.driver !== "codex" || !continuationKey?.trim()) return [];
  const excluded = new Set(input.visited);
  excluded.add(input.selection.instanceId);
  const digests = new Set<string>();
  if (input.source.accountDigest) digests.add(input.source.accountDigest);
  for (const candidate of input.candidates) {
    if (candidate.accountDigest && excluded.has(candidate.instanceId))
      digests.add(candidate.accountDigest);
  }
  return input.candidates
    .toSorted((left, right) =>
      left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0,
    )
    .flatMap((candidate) => {
      if (
        excluded.has(candidate.instanceId) ||
        (candidate.accountDigest && digests.has(candidate.accountDigest)) ||
        candidate.driver !== "codex" ||
        !candidate.enabled ||
        !candidate.projectEnabled ||
        candidate.continuationKey !== continuationKey
      )
        return [];
      excluded.add(candidate.instanceId);
      if (candidate.accountDigest) digests.add(candidate.accountDigest);
      return [{ ...input.selection, instanceId: candidate.instanceId }];
    });
}
