import * as Effect from "effect/Effect";
import { jonesCleanupBudget } from "../jones/cleanupBudget.ts";
import * as Cache from "./Cache.ts";

const upstreamCleanupBudget = { batchSize: 256, batches: 3 } as const;

export const budget = (jonesMode: boolean) =>
  jonesMode ? jonesCleanupBudget : upstreamCleanupBudget;

export const run = Effect.fn("TaskCache.cleanup")(function* (batches: number) {
  const cache = yield* Cache.Cache;
  yield* Effect.all(
    Array.from({ length: batches }, () => cache.cleanup),
    {
      concurrency: batches,
      discard: true,
    },
  );
});
