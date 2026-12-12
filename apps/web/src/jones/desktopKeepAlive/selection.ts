import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

export type KeptThreads = ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>;

// All local backends share the renderer. Views and other explicit subscribers mount separately.
const MAX_KEPT_THREADS = 3;

export function selectDesktopKeepAlives(
  running: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadId>>,
  previous: KeptThreads | undefined,
  needsDrain: (environmentId: EnvironmentId, threadId: ThreadId) => boolean,
): KeptThreads {
  const next = new Map<EnvironmentId, Set<ThreadId>>();
  let available = MAX_KEPT_THREADS;
  let changed = previous?.size !== running.size;

  // Reserve existing slots across all environments before admitting any new work.
  // A shell stop can precede the final detail events, so drains still occupy slots.
  for (const [environmentId, candidates] of running) {
    const prior = previous?.get(environmentId);
    const kept = new Set<ThreadId>();
    for (const threadId of prior ?? []) {
      if (candidates.includes(threadId) || needsDrain(environmentId, threadId)) {
        kept.add(threadId);
        available--;
      }
    }
    if (prior?.size !== kept.size) changed = true;
    next.set(environmentId, kept);
  }

  for (const [environmentId, candidates] of running) {
    if (available === 0) break;
    const kept = next.get(environmentId)!;
    for (const threadId of candidates) {
      if (kept.has(threadId)) continue;
      kept.add(threadId);
      changed = true;
      available--;
      if (available === 0) break;
    }
  }
  return previous && !changed ? previous : next;
}
