const bufferedBytes = 8 * 1024 * 1024;
const singleEventBytes = 9 * 1024 * 1024;

// A cursor cannot advance past a single indivisible event by retrying a smaller batch.
// Allow at most 1 MiB of headroom, only while that event is the entire retained set.
export function liveEventByteLimit(retainedItems: number, explicitLimit?: number): number {
  return explicitLimit ?? (retainedItems === 1 ? singleEventBytes : bufferedBytes);
}
