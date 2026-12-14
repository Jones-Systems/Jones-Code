import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";

type Turn = CodexSchema.V2ThreadReadResponse__Turn;
type Item = Turn["items"][number];
export type SilenceThread = Pick<
  CodexSchema.V2ThreadReadResponse["thread"],
  "id" | "turns" | "status"
>;

// A child lifecycle notification can share its call id with the spawn
// result. Both are materialized and only the result can close a writer.
export function silenceItemKey(item: Item) {
  return item.type === "subAgentActivity"
    ? JSON.stringify([item.id, item.type, item.agentThreadId, item.kind])
    : JSON.stringify([item.id, item.type]);
}

// Full-history thread/read can exhaust the shared transport's frame limit.
// Bound both page count and page size, and never publish a prefix as history.
export const readCodexSilenceTurn = Effect.fn("CodexSilenceRecovery.read")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  { threadId, turnId }: { threadId: string; turnId: string },
): Effect.fn.Return<{ thread: SilenceThread }, Effect.Error<ReturnType<typeof client.request>>> {
  const {
    thread: { id, status },
  } = yield* client.request("thread/read", { threadId, includeTurns: false });
  const empty = { thread: { id, status, turns: [] } };
  if (id !== threadId) return empty;
  let cursor: string | null = null;
  const seen = new Set<string>();
  let found: Turn | undefined;
  for (let page = 0; page < 4; page++) {
    const turns: CodexSchema.V2ThreadTurnsListResponse = yield* client.request(
      "thread/turns/list",
      {
        threadId,
        cursor,
        limit: 8,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    );
    found = turns.data.find((candidate) => candidate.id === turnId);
    if (found) break;
    cursor = turns.nextCursor ?? null;
    if (!cursor || seen.has(cursor)) return empty;
    seen.add(cursor);
  }
  if (!found) return empty;
  const turn = found;
  const result = (value: Turn) => ({ thread: { id, status, turns: [value] } });
  if (turn.itemsView === "full") return result(turn);
  const items: Item[] = [];
  const ids = new Set<string>();
  cursor = null;
  seen.clear();
  // Keep every discovered writer even if a later page is missing. Only the
  // final cursor proves a complete view. Leave time for the outer probe.
  const partial = () => result({ ...turn, items: [...turn.items, ...items] });
  return yield* Effect.gen(function* () {
    for (let page = 0; page < 64; page++) {
      const batch: CodexSchema.V2ThreadItemsListResponse = yield* client.request(
        "thread/items/list",
        {
          threadId,
          turnId,
          cursor,
          limit: 8,
          sortDirection: "asc",
        },
      );
      for (const entry of batch.data) {
        const key = silenceItemKey(entry.item);
        if (entry.turnId !== turnId || ids.has(key)) return partial();
        items.push(entry.item);
        ids.add(key);
      }
      cursor = batch.nextCursor ?? null;
      if (cursor === null) return result({ ...turn, items, itemsView: "full" });
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return partial();
  }).pipe(Effect.timeout("7 seconds"), Effect.orElseSucceed(partial));
});
