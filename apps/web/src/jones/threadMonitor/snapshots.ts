import {
  DESKTOP_THREAD_MONITOR_PROTOCOL,
  THREAD_MONITOR_LIMITS,
  threadMonitorFrameByteLength,
  type ThreadMonitorViewChunk,
  type ThreadMonitorEnvironment,
  type ThreadMonitorRow,
  type ThreadMonitorCounts,
} from "@t3tools/contracts/jones/desktopThreadMonitor";

export function monitorSnapshot(input: {
  publisherGeneration: string;
  revision: number;
  environments: ReadonlyArray<ThreadMonitorEnvironment>;
  rows: ReadonlyArray<ThreadMonitorRow>;
  counts: ThreadMonitorCounts;
}): ReadonlyArray<ThreadMonitorViewChunk> {
  const snapshotId = `${input.publisherGeneration}:${input.revision}`;
  const base = {
    type: "view" as const,
    publisherGeneration: input.publisherGeneration,
    revision: input.revision,
    snapshotId,
    replace: true,
    counts: input.counts,
  };
  const chunks: Array<{
    environments: ThreadMonitorEnvironment[];
    upserts: ThreadMonitorRow[];
    removed: [];
  }> = [];
  let part: (typeof chunks)[number] = { environments: [], upserts: [], removed: [] };
  // Keep the six-digit chunk index and count reservation until the final count is known.
  const emptyFrameBytes = threadMonitorFrameByteLength({
    schemaVersion: DESKTOP_THREAD_MONITOR_PROTOCOL,
    payload: { ...base, ...part, chunkIndex: 999999, chunkCount: 999999, complete: false },
  });
  let frameBytes = emptyFrameBytes;
  const reserveSpace = (
    item: ThreadMonitorEnvironment | ThreadMonitorRow,
    count: number,
    limit: number,
  ) => {
    const itemBytes = threadMonitorFrameByteLength(item);
    // The brackets are already counted. Only entries in the same array need a comma.
    const nextBytes = frameBytes + itemBytes + (count === 0 ? 0 : 1);
    if (count < limit && nextBytes <= THREAD_MONITOR_LIMITS.frameBytes) {
      frameBytes = nextBytes;
      return;
    }
    chunks.push(part);
    part = { environments: [], upserts: [], removed: [] };
    frameBytes = emptyFrameBytes + itemBytes;
  };
  for (const environment of input.environments) {
    reserveSpace(environment, part.environments.length, 64);
    part.environments.push(environment);
  }
  for (const row of input.rows) {
    reserveSpace(row, part.upserts.length, THREAD_MONITOR_LIMITS.rowUpserts);
    part.upserts.push(row);
  }
  chunks.push(part);
  return chunks.map((chunk, chunkIndex) => ({
    ...base,
    ...chunk,
    chunkIndex,
    chunkCount: chunks.length,
    complete: chunkIndex === chunks.length - 1,
  }));
}
