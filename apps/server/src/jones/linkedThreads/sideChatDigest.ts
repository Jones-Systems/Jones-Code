import type { OrchestrationV2Run, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { contextBoundaryOrdinal } from "../../orchestration-v2/contextBoundary.ts";

// Read the latest visible conversation at question time, even if the tab has been open
// for a while. The prompt formatter also caps individual excerpts and total characters.
export const readSideChatDigest = Effect.fn("LinkedThreads.readSideChatDigest")(function* (
  store: Pick<ProjectionStoreV2Shape, "getTimelinePage">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const page = yield* store.getTimelinePage(threadId, {
    view: "messages",
    tail: true,
    limit: 16,
  });
  const boundary = contextBoundaryOrdinal({ runs, turnItems: page.items.map((row) => row.item) });
  const allowed = new Set(
    runs
      .filter(
        (run) => run.ordinal >= boundary && run.status !== "queued" && run.status !== "rolled_back",
      )
      .map((run) => run.id),
  );
  return page.items.flatMap(({ item, visibility }) => {
    if (visibility === "synthetic") return [];
    if (visibility === "inherited" || item.runId === null) return boundary === 0 ? [item] : [];
    return allowed.has(item.runId) ? [item] : [];
  });
});
