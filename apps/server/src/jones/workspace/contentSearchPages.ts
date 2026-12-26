import type { GrepCursor, GrepMatch, GrepResult } from "@ff-labs/fff-node";
import type { ProjectSearchContentsResult } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";

const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
const CONTENT_SEARCH_SLICE_MS = 10;

const nextNodeTurn = Effect.callback<void>((resume) => {
  const immediate = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(immediate));
});

// The caller's WorkspaceSearchIndex.searchContents span covers these per-page steps.
export const collectContentSearchPages = Effect.fnUntraced(function* <E, P = undefined>(options: {
  readonly limit: number;
  readonly searchPage: (
    cursor: GrepCursor | null,
    budget: { readonly timeBudgetMs: number; readonly enforceTimeBudget: true },
  ) => Effect.Effect<GrepResult, E>;
  /**
   * Reads whatever `mapMatch` needs for one page of native hits before they are mapped. The page
   * carries the cursor it was read from, so a check can search the same page again.
   */
  readonly preparePage?: (
    items: ReadonlyArray<GrepMatch>,
    page: { readonly cursor: GrepCursor | null; readonly result: GrepResult },
  ) => Effect.Effect<P, E>;
  readonly mapMatch: (
    match: GrepMatch,
    page: P,
  ) => ProjectSearchContentsResult["matches"][number] | undefined;
}): Effect.fn.Return<ProjectSearchContentsResult, E> {
  const deadline = performance.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
  const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
  let nextCursor: GrepCursor | null = null;
  let hasNativeMatch = false;
  let regexFallbackError: string | undefined;

  do {
    const pageCursor = nextCursor;
    const result: GrepResult = yield* options.searchPage(pageCursor, {
      timeBudgetMs: hasNativeMatch
        ? Math.min(CONTENT_SEARCH_SLICE_MS, Math.max(1, Math.ceil(deadline - performance.now())))
        : CONTENT_SEARCH_SLICE_MS,
      enforceTimeBudget: true,
    });
    hasNativeMatch ||= result.items.length > 0;
    const page =
      options.preparePage === undefined
        ? undefined
        : yield* options.preparePage(result.items, { cursor: pageCursor, result });
    for (const match of result.items) {
      const mapped = options.mapMatch(match, page as P);
      if (mapped !== undefined) matches.push(mapped);
    }
    nextCursor = result.nextCursor;
    regexFallbackError ??= result.regexFallbackError;

    if (matches.length >= options.limit || nextCursor === null) break;
    // Native grep normally ignores its deadline until a hit. Preserve rare-match
    // discovery while bounding each synchronous call, including zero-hit pages.
    if (hasNativeMatch && performance.now() >= deadline) break;
    // Effect.yieldNow alone need not let Node process I/O or cancellation.
    yield* nextNodeTurn;
    if (hasNativeMatch && performance.now() >= deadline) break;
  } while (true);

  return {
    matches: matches.slice(0, options.limit),
    truncated: matches.length > options.limit || nextCursor !== null,
    ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
  };
});
