import type { RoutingIndexInput, RoutingIndexResult } from "@t3tools/contracts/jones/routingIndex";
import { lookupWords, normalizeLookup, queryWords } from "./lookupWords.ts";

type RoutingThread = RoutingIndexResult["threads"][number];

export type RoutingCandidate = Omit<
  RoutingThread,
  "status" | "createdAt" | "matchReason" | "lastNonTrivialOwnerExcerpt" | "settled"
> & {
  readonly settled: boolean;
  readonly workstreamDescription: string | null;
  /** What was asked of the thread; see `readLookupText`. */
  readonly lookupText: string | null;
};

type MatchReason = RoutingThread["matchReason"];

export const byRecency = (a: RoutingCandidate, b: RoutingCandidate): number =>
  (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) ||
  (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0);

/** What a query word is worth in each field, strongest reason first. */
const FIELD_WEIGHTS = [
  ["title", 40],
  ["branch", 30],
  ["workstream", 12],
  ["project", 8],
  ["description", 6],
  ["owner_excerpt", 20],
] as const satisfies ReadonlyArray<readonly [MatchReason, number]>;

/**
 * How much each query word tells the candidates apart, from near 0 for a word most of them hold
 * to 1 for a word none does. The scale keeps an exact title ahead of any pile of shared words.
 */
const rarity = (
  query: ReadonlySet<string>,
  candidates: ReadonlyArray<ReadonlyArray<ReadonlySet<string>>>,
) => {
  const total = candidates.length + 1;
  return new Map(
    [...query].map((word) => {
      const holders = candidates.filter((fields) => fields.some((field) => field.has(word))).length;
      return [word, Math.log(total / (holders + 0.5)) / Math.log(total / 0.5)] as const;
    }),
  );
};

export function rankThreads(candidates: ReadonlyArray<RoutingCandidate>, input: RoutingIndexInput) {
  const query = normalizeLookup(input.query ?? null);
  const limit = input.limit ?? 8;
  if (!query) {
    return {
      page: candidates
        .toSorted(byRecency)
        .slice(0, limit)
        .map((candidate) => ({ candidate, score: 0, matchReason: "recent" as MatchReason })),
      truncated: candidates.length > limit,
    };
  }
  const rows = candidates.map((candidate) => {
    const title = normalizeLookup(candidate.title);
    const branch = normalizeLookup(candidate.branch);
    const workstream = normalizeLookup(candidate.workstreamName);
    const project = normalizeLookup(candidate.projectTitle);
    const phrases: ReadonlyArray<readonly [number, MatchReason]> = [
      [title === query ? 1000 : 0, "exact_title"],
      [branch === query ? 900 : 0, "branch"],
      [project === query ? 700 : 0, "project"],
      [workstream === query ? 650 : 0, "workstream"],
      [title.includes(query) ? 300 : 0, "title"],
    ];
    const fields = [
      title,
      branch,
      workstream,
      project,
      normalizeLookup(candidate.workstreamDescription),
      normalizeLookup(candidate.lookupText),
    ].map(lookupWords);
    return { candidate, phrases, fields };
  });
  const wanted = rarity(
    queryWords(query),
    rows.map(({ fields }) => fields),
  );
  const matches = rows.flatMap(({ candidate, phrases, fields }) => {
    let score = 0;
    let matchReason: MatchReason = "recent";
    const add = (points: number, reason: MatchReason) => {
      if (score === 0 && points > 0) matchReason = reason;
      score += points;
    };
    for (const [points, reason] of phrases) add(points, reason);
    for (const [index, [reason, weight]] of FIELD_WEIGHTS.entries()) {
      let points = 0;
      for (const [word, worth] of wanted) if (fields[index]?.has(word)) points += weight * worth;
      add(points, reason);
    }
    // `includeAll` fills the page with open threads, never with settled ones nobody asked about.
    return score > 0 || (input.includeAll && !candidate.settled)
      ? [{ candidate, score, matchReason }]
      : [];
  });
  return {
    page: matches
      .toSorted((a, b) => b.score - a.score || byRecency(a.candidate, b.candidate))
      .slice(0, limit),
    truncated: matches.length > limit,
  };
}

/** Whether a Workstream's own name or description holds a word of the query. */
export const matchesWorkstream = (
  query: string,
  workstream: { readonly name: string; readonly description: string | null },
) => {
  const held = lookupWords(normalizeLookup(`${workstream.name} ${workstream.description ?? ""}`));
  return [...queryWords(normalizeLookup(query))].some((word) => held.has(word));
};
