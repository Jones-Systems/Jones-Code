import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

const SNAPSHOT_REF = /^(.+\/)pre-rewind(?:-[0-9a-f]{32})?$/;

/** The ordinal prefix of the scope a rewind snapshot sits in, or null for any other ref. */
export const snapshotOrdinalPrefix = (ref: string) => {
  const scope = SNAPSHOT_REF.exec(ref)?.[1];
  return scope === undefined ? null : `${scope}ordinal/`;
};

/**
 * Sorts the rewind snapshots of deleted threads' scopes, keyed by ordinal prefix. One left behind
 * may be the only copy of files its rewind could not put back, so it stays while the folder does.
 */
export const sortRewindSnapshots = Effect.fn("RewindSnapshots.sort")(function* (
  fileSystem: FileSystem.FileSystem,
  input: {
    readonly refs: ReadonlyArray<string>;
    readonly deletedPrefixes: ReadonlySet<string>;
    readonly folderByPrefix: ReadonlyMap<string, string>;
  },
) {
  const removable: string[] = [];
  const keptPrefixes = new Set<string>();
  for (const ref of input.refs) {
    const prefix = snapshotOrdinalPrefix(ref);
    if (prefix === null || !input.deletedPrefixes.has(prefix)) continue;
    const folder = input.folderByPrefix.get(prefix);
    if (folder === undefined || (yield* fileSystem.exists(folder))) keptPrefixes.add(prefix);
    else removable.push(ref);
  }
  return { removable, keptPrefixes };
});
