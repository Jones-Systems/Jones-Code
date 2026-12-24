import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { contextBoundaryOrdinal } from "../../orchestration-v2/contextBoundary.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";

/**
 * Jones: a side chat starts from the parent's current context, so its digest leaves out what a
 * fresh-context run cleared (7f7cf86083). Upstream's digest covers every run after the fork point.
 * Returns the digest's run ids with the cleared runs, imported history and inherited rows removed.
 */
export const sideChatRunsSinceContextBoundary = Effect.fn(
  "LinkedThreads.sideChatRunsSinceContextBoundary",
)(function* (
  store: Pick<ProjectionStoreV2Shape, "getHandoffItems">,
  source: { readonly threadId: ThreadId; readonly runs: ReadonlyArray<OrchestrationV2Run> },
  runIds: ReadonlyArray<RunId | null>,
) {
  const fresh = source.runs.filter((run) => run.freshContext === true);
  if (fresh.length === 0) return { boundary: 0, runIds };
  // The prompts tell a scheduled fresh-session run, which does not clear the thread, from /clear.
  const prompts = (yield* store.getHandoffItems(
    source.threadId,
    fresh.map((run) => run.id),
  )).filter((item) => item.type === "user_message");
  const boundary = contextBoundaryOrdinal({ runs: source.runs, turnItems: prompts });
  if (boundary === 0) return { boundary, runIds };
  const kept = new Set(source.runs.filter((run) => run.ordinal >= boundary).map((run) => run.id));
  return { boundary, runIds: runIds.filter((runId) => runId !== null && kept.has(runId)) };
});
