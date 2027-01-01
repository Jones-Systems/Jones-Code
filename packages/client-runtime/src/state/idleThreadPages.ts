import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PageSaveConnection } from "../jones/idlePageSaves/connection.ts";
import { isStillWorthSaving, isWorthSavingAhead } from "../jones/idlePageSaves/worthSaving.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

type ListedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride"> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0];

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
}

/**
 * The listed threads that stopped working since `seen`, newest first, and the next `seen`.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
export function threadsThatWentIdle<T extends ListedThread>(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<T>,
  now: string,
  // Jones: applied before the cap, so a skipped thread never takes the place of a wanted one.
  isWanted: (thread: T) => boolean = () => true,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<ScopedThreadRef>;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: T[] = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    next.set(key, { environmentId: thread.environmentId, working, runId, finished });
    if (working) continue;
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working && previous.runId === runId && previous.finished === finished;
    if (unchanged) continue;
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) continue;
    if (!isWanted(thread)) continue;
    idle.push(thread);
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  return {
    seen: next,
    idle: idle
      .sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)))
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE)
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
  };
}

/**
 * Calls `save` for each listed thread the user is likely to open (`isWorthSavingAhead`) as it stops
 * working, whatever screen shows, so its latest page is on the device first. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (ref: ScopedThreadRef) => void;
  /** Jones: hands back the pages a metered connection skipped once it allows them. */
  readonly connection?: PageSaveConnection;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => thread !== previous[index]);
    previous = listed;
    if (threads.length === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const now = new Date().toISOString();
    const result = threadsThatWentIdle(seen, threads, now, (thread) =>
      isWorthSavingAhead(thread, now),
    );
    seen = result.seen;
    for (const ref of result.idle) input.save(ref);
  };
  const stillWanted = ({ environmentId, threadId }: ScopedThreadRef) => {
    const thread = input.registry
      .get(input.threadsAtom)
      .find((each) => each.id === threadId && each.environmentId === environmentId);
    // oxlint-disable-next-line effecttsgo/global-date -- Connection changes arrive outside an Effect runtime
    return thread !== undefined && isStillWorthSaving(thread, new Date().toISOString());
  };
  const stopRetry = input.connection?.onRetry((refs) => {
    for (const ref of refs) if (stillWanted(ref)) input.save(ref);
  }, stillWanted);
  const stopUpdates = input.registry.subscribe(input.threadsAtom, update, { immediate: true });
  return () => {
    stopRetry?.();
    stopUpdates();
  };
}
