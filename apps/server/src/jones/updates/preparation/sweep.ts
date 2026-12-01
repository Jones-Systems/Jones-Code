// @effect-diagnostics nodeBuiltinImport:off
// Runs inside the preparation worker. Locks serialize owners; durable lifecycle evidence must
// additionally prove process-group and native-effect release before scratch can be removed.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  QualifiedRuntimeBlockedError,
  readStagedQualifiedReceipt,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import { decodeServiceState, SERVICE_STATE_FILE } from "../../../cloud/serviceProtocol.ts";
import {
  listStageReservations,
  privateStagePath,
  releaseStageStorage,
  stageOwnerLock,
} from "../../cloud/stageStorage.ts";
import { retireStaleStagedSelections, stageSelectionReferences } from "../stagedSelection.ts";
import { ownedScratchRemover } from "../../cloud/ownedScratch.ts";
import {
  preparationLifecycle,
  preparationLifecycleJobIds,
  readTerminalRelease,
} from "./lifecycle.ts";
import {
  isPreparationJobId,
  preparationJobLock,
  preparationJobsDirectory,
  readBoundedJson,
  type PreparationSweep,
} from "./protocol.ts";

const ATTEMPT = /^stage-[a-zA-Z0-9]+$/;
const HANDLE = /^[a-f0-9]{64}$/;
const COMPLETION = /^[a-f0-9]{64}\.json$/;
/** Completed downloads kept for a re-stage; older ones are retired so failed candidates cannot accumulate. */
export const RETAINED_COMPLETED_STAGES = 2;

async function names(directory: string): Promise<ReadonlyArray<string>> {
  try {
    const stat = await NodeFSP.lstat(directory);
    if (!stat.isDirectory()) return [];
    return await NodeFSP.readdir(directory);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
}

/**
 * Whether a completion index selects a directory in this attempt. Anything unreadable or unknown
 * counts as selected, so the attempt is retained rather than guessed about.
 */
async function selectedAttempt(root: string, attempt: string): Promise<boolean> {
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(attempt);
  } catch {
    return true;
  }
  for (const handle of entries) {
    if (!HANDLE.test(handle)) continue;
    try {
      const index = await readBoundedJson(NodePath.join(root, "completed", `${handle}.json`), 4096);
      if (
        typeof index !== "object" ||
        index === null ||
        !("directory" in index) ||
        typeof index.directory !== "string" ||
        index.directory === NodePath.join(attempt, handle)
      )
        return true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

/**
 * Unlinks the completion indexes of all but the newest `RETAINED_COMPLETED_STAGES` downloads, by
 * publication time; their attempts then count as unselected. An index naming a legacy completed
 * directory outside `attempts/` is never touched.
 */
async function retireStaleCompletions(cacheRoot: string): Promise<number> {
  const completed = NodePath.join(cacheRoot, "completed");
  const indexes: Array<{ readonly path: string; readonly published: number }> = [];
  for (const name of await names(completed)) {
    if (!COMPLETION.test(name)) continue;
    const path = NodePath.join(completed, name);
    const stat = await NodeFSP.lstat(path).catch(() => undefined);
    if (stat?.isFile()) indexes.push({ path, published: stat.mtimeMs });
  }
  indexes.sort((left, right) => right.published - left.published);
  let failed = 0;
  for (const { path } of indexes.slice(RETAINED_COMPLETED_STAGES)) {
    try {
      const index = await readBoundedJson(path, 4096);
      const directory =
        typeof index === "object" && index !== null && "directory" in index
          ? index.directory
          : undefined;
      const relative =
        typeof directory === "string"
          ? NodePath.relative(cacheRoot, directory).split(NodePath.sep)
          : [];
      if (relative.length === 3 && relative[0] === "attempts" && ATTEMPT.test(relative[1] ?? ""))
        await NodeFSP.unlink(path);
    } catch {
      failed += 1;
    }
  }
  return failed;
}

/** A launcher can accept a private payload only while it is the retained selection. */
async function sweepStageStorage(baseDir: string, keepJob: string) {
  let removed = 0;
  let retained = 0;
  let failed = 0;
  let reservations: Awaited<ReturnType<typeof listStageReservations>>;
  try {
    reservations = await withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", () =>
      listStageReservations(baseDir),
    );
  } catch (cause) {
    if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy")
      return { removed, retained, failed };
    return { removed, retained, failed: 1 };
  }
  const absent = (path: string) =>
    NodeFSP.lstat(path).then(
      () => false,
      (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return true;
      },
    );
  for (const reservation of reservations) {
    if (
      reservation.handle === keepJob ||
      !(await readTerminalRelease(baseDir, reservation.handle))
    ) {
      retained += 1;
      continue;
    }
    try {
      const released = await withQualifiedRuntimeLock(
        baseDir,
        stageOwnerLock(reservation.handle),
        () =>
          withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", async () => {
            const state = decodeServiceState(
              await readBoundedJson(
                NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE),
                64 * 1024,
              ),
            );
            if (state === undefined || state.update?.status === "pending") return false;
            const update = state.update;
            const committed =
              update?.status === "committed" &&
              update.targetVersion === reservation.version &&
              state.activeVersion === reservation.version;
            const published = NodePath.join(baseDir, "runtime", "versions", reservation.version);
            // Never release the running version or a commit's rollback target.
            const runnable = new Set([state.activeVersion]);
            if (update?.status === "committed") runnable.add(update.fromVersion);
            if (reservation.mode === "legacy") {
              // Older launchers still install from the shared cache. Keep abandoned
              // publications charged without claiming ownership of their bytes.
              if (!committed && !(await absent(published))) return false;
            } else {
              const privateAbsent = await absent(privateStagePath(baseDir, reservation.handle));
              const acceptedCommit =
                committed && update?.qualified?.stagedHandle === reservation.handle;
              // Only the current binding's pointer can select a stage. Pointers for an earlier
              // active version are never removed by an install, so they must not hold storage.
              const references = await stageSelectionReferences(
                baseDir,
                (binding) => binding.activeVersion === state.activeVersion,
              );
              const referenced = references.referenced.has(reservation.handle);
              if (referenced && !(acceptedCommit && privateAbsent)) return false;
              if (privateAbsent && !acceptedCommit && !(await absent(published))) {
                const stage = await readStagedQualifiedReceipt(baseDir, reservation.handle).catch(
                  (cause: NodeJS.ErrnoException) => {
                    if (cause.code === "ENOENT") return undefined;
                    throw cause;
                  },
                );
                // The launcher promotes a private stage into the shared cache only after it
                // durably records that handle's pending update, so a terminal update for another
                // handle proves this trial ended. Keep it charged until then, and whenever its
                // version could still run. Release only the accounting: the shared copy stays.
                const superseded =
                  update !== undefined &&
                  update.qualified?.stagedHandle !== reservation.handle &&
                  !runnable.has(reservation.version);
                if (stage?.privateStage === true && !superseded) return false;
              } else if (!privateAbsent) {
                // Removing the private payload must not leave a pointer that could select it.
                await retireStaleStagedSelections(
                  reservation.handle,
                  references.stale.get(reservation.handle) ?? [],
                );
              }
            }
            await releaseStageStorage(baseDir, reservation);
            return true;
          }),
      );
      if (released) removed += 1;
      else retained += 1;
    } catch (cause) {
      if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy") retained += 1;
      else failed += 1;
    }
  }
  return { removed, retained, failed };
}

/**
 * Remove dead-owner job directories under their owner lock, including extraction/worker scratch.
 * Retire older completed downloads, then remove Actions attempts unselected by any completion index.
 * Remove killed .jones-stage-* runtime copies under the runtime lock.
 * Retain live jobs, DMG mounts and adoption/legacy extraction scratch.
 */
export async function sweepPreparationLeftovers(input: {
  readonly baseDir: string;
  readonly cacheRoot: string;
  readonly keepJob: string;
}): Promise<PreparationSweep> {
  const remove = ownedScratchRemover();
  const baseDir = await NodeFSP.realpath(input.baseDir);
  let removed = 0;
  let retained = 0;
  let failed = 0;
  const removedJobIds: string[] = [];
  const retainedJobIds: string[] = [];
  let unresolved = false;
  const removeEach = async (paths: ReadonlyArray<string>) => {
    for (const path of paths) {
      try {
        await remove(path);
        removed += 1;
      } catch {
        failed += 1;
      }
    }
  };

  const jobs = preparationJobsDirectory(baseDir);
  for (const name of await names(jobs)) {
    if (name === input.keepJob) continue;
    if (!isPreparationJobId(name)) {
      retained += 1;
      continue;
    }
    try {
      await withQualifiedRuntimeLock(baseDir, preparationJobLock(name), async () => {
        const release = await preparationLifecycle(baseDir, name).release();
        if (release !== "released" && release !== "not-started") {
          unresolved = true;
          retained += 1;
          if (retainedJobIds.length < 64) retainedJobIds.push(name);
          return;
        }
        await remove(NodePath.join(jobs, name));
        removed += 1;
        if (removedJobIds.length < 64) removedJobIds.push(name);
      });
    } catch (cause) {
      if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy") {
        unresolved = true;
        retained += 1;
        if (retainedJobIds.length < 64) retainedJobIds.push(name);
      }
      // Its owner removed it first.
      else if ((cause as NodeJS.ErrnoException).code !== "ENOENT") failed += 1;
    }
  }

  for (const id of await preparationLifecycleJobIds(baseDir)) {
    if (id === input.keepJob) continue;
    if (await readTerminalRelease(baseDir, id)) continue;
    try {
      const release = await withQualifiedRuntimeLock(baseDir, preparationJobLock(id), () =>
        preparationLifecycle(baseDir, id).release(),
      );
      if (release !== "released" && release !== "not-started") unresolved = true;
    } catch {
      unresolved = true;
    }
  }
  // A descendant can outlive both locks and still write shared download/runtime scratch.
  if (unresolved) return { removed, retained, failed, removedJobIds, retainedJobIds };

  const storage = await sweepStageStorage(baseDir, input.keepJob);
  removed += storage.removed;
  retained += storage.retained;
  failed += storage.failed;

  const cacheRoot = await NodeFSP.realpath(input.cacheRoot).catch(() => undefined);
  if (cacheRoot !== undefined) {
    failed += await retireStaleCompletions(cacheRoot);
    const attempts = NodePath.join(cacheRoot, "attempts");
    const unselected: string[] = [];
    for (const name of await names(attempts)) {
      const attempt = NodePath.join(attempts, name);
      if (ATTEMPT.test(name) && !(await selectedAttempt(cacheRoot, attempt)))
        unselected.push(attempt);
      else retained += 1;
    }
    await removeEach(unselected);
  }

  const versions = NodePath.join(baseDir, "runtime", "versions");
  const stageScratch = (await names(versions))
    .filter((name) => name.startsWith(".jones-stage-"))
    .map((name) => NodePath.join(versions, name));
  if (stageScratch.length > 0) {
    try {
      await withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", () =>
        removeEach(stageScratch),
      );
    } catch {
      retained += stageScratch.length;
    }
  }

  for (const name of await names(NodePath.join(baseDir, "runtime")))
    if (name.startsWith(".jones-dmg-mount-") || name.startsWith(".jones-extract-")) retained += 1;
  return { removed, retained, failed, removedJobIds, retainedJobIds };
}
