import type { RoutingIndexInput, RoutingIndexResult } from "@t3tools/contracts/jones/routingIndex";

export type RoutingCandidate = Omit<
  RoutingIndexResult["threads"][number],
  "status" | "createdAt" | "matchReason"
> & { readonly workstreamDescription: string | null };

type MatchReason = RoutingIndexResult["threads"][number]["matchReason"];
const normalize = (value: string | null) =>
  (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const tokens = (value: string) => new Set(value.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []);

export const byRecency = (a: RoutingCandidate, b: RoutingCandidate): number =>
  (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) ||
  (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0);

export function rankThreads(candidates: ReadonlyArray<RoutingCandidate>, input: RoutingIndexInput) {
  const query = normalize(input.query ?? null);
  const queryTokens = tokens(query);
  const tokenScore = (field: string, weight: number) => {
    const words = tokens(field);
    let score = 0;
    for (const word of queryTokens) if (words.has(word)) score += weight;
    return score;
  };

  const matches = candidates.flatMap((candidate) => {
    if (!query) return [{ candidate, score: 0, matchReason: "recent" as MatchReason }];
    const title = normalize(candidate.title);
    const branch = normalize(candidate.branch);
    const project = normalize(candidate.projectTitle);
    const workstream = normalize(candidate.workstreamName);
    const features: ReadonlyArray<readonly [number, MatchReason]> = [
      [title === query ? 1000 : 0, "exact_title"],
      [branch === query ? 900 : 0, "branch"],
      [project === query ? 700 : 0, "project"],
      [workstream === query ? 650 : 0, "workstream"],
      [title.includes(query) ? 300 : 0, "title"],
      [tokenScore(title, 40), "title"],
      [tokenScore(branch, 30), "branch"],
      [tokenScore(workstream, 25), "workstream"],
      [tokenScore(project, 20), "project"],
      [tokenScore(normalize(candidate.workstreamDescription), 12), "description"],
      [tokenScore(normalize(candidate.lastNonTrivialOwnerExcerpt), 8), "owner_excerpt"],
    ];
    let score = 0;
    let matchReason: MatchReason = "recent";
    for (const [points, reason] of features) {
      if (score === 0 && points > 0) matchReason = reason;
      score += points;
    }
    return score > 0 || input.includeAll ? [{ candidate, score, matchReason }] : [];
  });
  const limit = input.limit ?? 8;
  return {
    page: matches
      .sort((a, b) => b.score - a.score || byRecency(a.candidate, b.candidate))
      .slice(0, limit),
    truncated: matches.length > limit,
  };
}
