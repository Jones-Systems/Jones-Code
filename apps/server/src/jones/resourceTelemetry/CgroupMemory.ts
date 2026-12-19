import * as Effect from "effect/Effect";

const CGROUP_ROOT = "/sys/fs/cgroup";

interface MemoryBounds {
  readonly totalMemoryBytes: number;
  readonly availableMemoryBytes: number;
}

function statNumber(stat: string, key: string): number | null {
  const value = new RegExp(`^${key} (\\d+)$`, "m").exec(stat)?.[1];
  return value === undefined ? null : Number(value);
}

function limitNumber(text: string): number | null {
  const value = /^(\d+)$/m.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

/**
 * The server's cgroup and every ancestor below the cgroup v2 mount root, nearest first. The host root has
 * no memory.max, but a container's own cgroup is the mount root and does, so it stays listed.
 */
export function memoryCgroupChain(cgroup: string, root = CGROUP_ROOT): ReadonlyArray<string> {
  if (cgroup !== root && !cgroup.startsWith(`${root}/`)) return [];
  if (cgroup === root) return [cgroup];
  const chain: string[] = [];
  for (let dir = cgroup; dir.length > root.length; dir = dir.slice(0, dir.lastIndexOf("/")))
    chain.push(dir);
  return chain;
}

/**
 * Clean page cache the kernel can drop before a cgroup reaches memory.max. Shared memory (tmpfs)
 * sits on the file LRU but cannot be dropped, and dirty or writeback pages must reach disk first.
 */
export function reclaimableFileBytes(stat: string): number {
  const inactiveFile = statNumber(stat, "inactive_file") ?? 0;
  const file = statNumber(stat, "file");
  const candidate =
    file === null
      ? inactiveFile
      : Math.min(inactiveFile, Math.max(0, file - (statNumber(stat, "shmem") ?? 0)));
  const fileDirty = statNumber(stat, "file_dirty") ?? 0;
  const fileWriteback = statNumber(stat, "file_writeback") ?? 0;
  return Math.max(0, candidate - fileDirty - fileWriteback);
}

/**
 * Tightens host memory by every capped cgroup from the server's up to the slice above it. A
 * service left at `memory.max max` still shares its parent slice's limit, which its PSI reflects.
 * Cgroups without a finite limit or a usage reading leave the bounds unchanged.
 */
export const boundByCgroupMemory = Effect.fnUntraced(function* (
  readFile: (path: string) => Effect.Effect<string>,
  cgroup: string,
  host: MemoryBounds,
  root = CGROUP_ROOT,
) {
  let { totalMemoryBytes, availableMemoryBytes } = host;
  for (const dir of memoryCgroupChain(cgroup, root)) {
    const memoryMax = limitNumber(yield* readFile(`${dir}/memory.max`));
    if (memoryMax === null) continue;
    const memoryCurrent = limitNumber(yield* readFile(`${dir}/memory.current`));
    // Without usage, a capped total would read as a near-empty cgroup; keep the bounds instead.
    if (memoryCurrent === null) continue;
    const reclaimable = reclaimableFileBytes(yield* readFile(`${dir}/memory.stat`));
    totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
    availableMemoryBytes = Math.min(
      availableMemoryBytes,
      Math.max(0, memoryMax - Math.max(0, memoryCurrent - reclaimable)),
    );
  }
  return { totalMemoryBytes, availableMemoryBytes } satisfies MemoryBounds;
});
