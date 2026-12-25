// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// Runs inside the preparation worker. Locks serialize owners; durable lifecycle evidence must
// additionally prove process-group and native-effect release before scratch can be removed.
import * as NodeChildProcess from "node:child_process";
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
import { stageSlotHold } from "./stageSlots.ts";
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
import {
  checkJobsDirectory,
  checkPreparationHistory,
  compactReleasedJobs,
  jobScratchIdentity,
} from "./releasedLedger.ts";

const ATTEMPT = /^stage-[a-zA-Z0-9]+$/;
const HANDLE = /^[a-f0-9]{64}$/;
const COMPLETION = /^[a-f0-9]{64}\.json$/;
const DMG_MOUNT = /^\.jones-dmg-mount-[a-zA-Z0-9]+$/;
const EXTRACT = /^\.jones-extract-[a-zA-Z0-9]+$/;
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
              // Older launchers install from the shared cache, so its bytes always stay. The slot
              // is freed only when nothing can still install or run this version.
              if (
                !(await absent(published)) &&
                stageSlotHold(
                  reservation,
                  state,
                  await stageSelectionReferences(
                    baseDir,
                    (binding) => binding.activeVersion === state.activeVersion,
                  ),
                ) !== undefined
              )
                return false;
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
                // Promotion follows a durable pending update for this handle, so any terminal
                // update proves the trial ended; a retry records a new pending update first.
                // Keep the slot while this version could run. Release only the accounting.
                const settled = update !== undefined && !runnable.has(reservation.version);
                if (stage?.privateStage === true && !settled) return false;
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

/** Mount points attached on this host, or `undefined` when the inventory cannot be read. */
export type MountInventory = () => Promise<ReadonlyArray<string> | undefined>;
const INVENTORY_LIMIT = 2 * 1024 * 1024;

function boundedOutput(file: string, args: ReadonlyArray<string>, stdin?: string) {
  return new Promise<string | undefined>((resolve) => {
    const child = NodeChildProcess.execFile(
      file,
      [...args],
      { encoding: "utf8", maxBuffer: INVENTORY_LIMIT, timeout: 10_000, killSignal: "SIGKILL" },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

const absolute = (path: unknown): path is string =>
  typeof path === "string" &&
  path.length <= 4096 &&
  !/[\0\uFFFD]/u.test(path) &&
  NodePath.isAbsolute(path) &&
  NodePath.resolve(path) === path;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A malformed or truncated row makes the entire absence proof unusable. */
export function decodeMountInventory(
  platform: "linux" | "darwin",
  text: string,
): readonly string[] | undefined {
  if (
    !text ||
    Buffer.byteLength(text) > INVENTORY_LIMIT ||
    text.includes("\uFFFD") ||
    text.includes("\0")
  )
    return undefined;
  const mounts: string[] = [];
  if (platform === "darwin") {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!record(raw) || !Array.isArray(raw.images) || raw.images.length > 1024) return undefined;
    const devices = new Set<string>();
    for (const image of raw.images) {
      if (!record(image) || !absolute(image["image-path"])) return undefined;
      const entries = image["system-entities"];
      if (!Array.isArray(entries) || entries.length === 0) return undefined;
      const start = mounts.length;
      for (const entry of entries) {
        if (!record(entry)) return undefined;
        const device = entry["dev-entry"];
        if (
          typeof device !== "string" ||
          !/^\/dev\/disk[0-9]+(?:s[0-9]+)*$/.test(device) ||
          devices.has(device) ||
          devices.size >= 8192
        )
          return undefined;
        devices.add(device);
        const mount = entry["mount-point"];
        if (mount === undefined) continue;
        if (!absolute(mount)) return undefined;
        mounts.push(mount);
      }
      // A device may still be attached after unmount. No path proves it disjoint.
      if (mounts.length === start) return undefined;
    }
  } else {
    if (!text.endsWith("\n")) return undefined;
    const ids = new Set<string>();
    const decode = (field: string) =>
      field.replace(/\\(040|011|012|134)/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
    for (const line of text.slice(0, -1).split("\n")) {
      const fields = line.split(" ");
      const split = fields.indexOf("-");
      const [id, parent, device, root, point, options] = fields;
      if (
        !id ||
        !parent ||
        !device ||
        !root ||
        !point ||
        !options ||
        fields.some((field) => !field) ||
        split < 6 ||
        fields.length !== split + 4 ||
        !/^[1-9]\d*$/.test(id) ||
        ids.has(id) ||
        !/^\d+$/.test(parent) ||
        !/^\d+:\d+$/.test(device) ||
        !/^(ro|rw)(,|$)/.test(options) ||
        /\\(?!040|011|012|134)/.test(root + " " + point) ||
        !absolute(decode(root)) ||
        !absolute(decode(point))
      )
        return undefined;
      ids.add(id);
      mounts.push(decode(point));
    }
    if (!mounts.includes("/")) return undefined;
  }
  return mounts;
}

function hostMountInventory(platform: NodeJS.Platform): MountInventory {
  return async () => {
    if (platform === "darwin") {
      const plist = await boundedOutput("/usr/bin/hdiutil", ["info", "-plist"]);
      if (!plist || plist.includes("\uFFFD")) return undefined;
      const json = await boundedOutput(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", "-"],
        plist,
      );
      return json === undefined ? undefined : decodeMountInventory(platform, json);
    }
    if (platform !== "linux") return undefined;
    const file = await NodeFSP.open("/proc/self/mountinfo", "r");
    try {
      const bytes = Buffer.alloc(INVENTORY_LIMIT + 1);
      let size = 0;
      while (size <= INVENTORY_LIMIT) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (bytesRead === 0) return decodeMountInventory(platform, bytes.toString("utf8", 0, size));
        size += bytesRead;
      }
      return undefined;
    } finally {
      await file.close();
    }
  };
}

/** Neither absence from the inventory nor an empty directory alone proves detach. */
async function reclaimDetachedScratch(runtime: string, inventory: MountInventory) {
  let removed = 0;
  const entries = await names(runtime);
  const candidates = entries.filter((name) => DMG_MOUNT.test(name) || EXTRACT.test(name));
  if (candidates.length === 0) return { removed, retained: 0 };
  const keep = () => ({ removed, retained: candidates.length - removed });
  const parent = await NodeFSP.lstat(runtime);
  const uid = process.getuid?.();
  const plain = async (path: string) => {
    const stat = await NodeFSP.lstat(path);
    if (
      !stat.isDirectory() ||
      stat.dev !== parent.dev ||
      uid === undefined ||
      stat.uid !== uid ||
      (stat.mode & 0o022) !== 0 ||
      (await NodeFSP.realpath(path)) !== path
    )
      return undefined;
    return stat.ino;
  };
  if ((await plain(runtime)) === undefined) return keep();
  // Host adoption persists pending intent before spawning hdiutil. The command can
  // outlive the lock holder and attach after a seemingly empty inventory.
  const adoption = "jones-host-adoption.json";
  if (entries.some((name) => name.startsWith(adoption + "."))) return keep();
  if (entries.includes(adoption)) {
    const receipt = await readBoundedJson(NodePath.join(runtime, adoption), 1024 * 1024);
    if (
      !record(receipt) ||
      receipt.schema !== 1 ||
      receipt.status !== "applied" ||
      receipt.baseDir !== NodePath.dirname(runtime) ||
      typeof receipt.processId !== "number" ||
      !Number.isSafeInteger(receipt.processId) ||
      receipt.processId <= 1
    )
      return keep();
  }
  // An orphan effect or partial launch is invisible to the normal launch-file scan.
  // Do not infer detach from that absence.
  const lifecycle = new Set(await names(NodePath.join(runtime, "jones-preparation", "lifecycle")));
  for (const name of lifecycle) {
    const id = name.slice(0, 36);
    if (
      !isPreparationJobId(id) ||
      !lifecycle.has(id + ".json") ||
      (name !== id + ".json" && name !== id + ".effects.json")
    )
      return keep();
  }
  const attached = await inventory();
  if (attached === undefined) return keep();
  const mounts = new Set<string>();
  for (const path of attached) {
    if (!absolute(path)) return keep();
    mounts.add(path);
    // An unresolvable alias cannot prove disjointness.
    mounts.add(await NodeFSP.realpath(path));
  }
  // A recovery replay keeps its original mount path, even after a successful detach.
  const recovery = NodePath.join(runtime, "jones-preparation-recovery");
  const proofs = await NodeFSP.lstat(recovery).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
  });
  if (proofs) {
    if ((await plain(recovery)) === undefined) return keep();
    for (const name of await NodeFSP.readdir(recovery)) {
      const proof = await readBoundedJson(NodePath.join(recovery, name), 1024 * 1024);
      if (!record(proof) || !record(proof.input) || !absolute(proof.input.mountPath)) return keep();
      mounts.add(proof.input.mountPath);
    }
  }
  for (const name of candidates) {
    const owner = NodePath.join(runtime, name);
    try {
      if ([...mounts].some((mount) => mount === owner || mount.startsWith(owner + NodePath.sep)))
        continue;
      const inode = await plain(owner);
      if (inode === undefined) continue;
      const entries = await NodeFSP.readdir(owner);
      if (entries.length) {
        if (!DMG_MOUNT.test(name) || entries.length !== 1 || entries[0] !== "volume") continue;
        const volume = NodePath.join(owner, "volume");
        const child = await plain(volume);
        if (
          child === undefined ||
          (await NodeFSP.readdir(volume)).length ||
          (await plain(owner)) !== inode ||
          (await plain(volume)) !== child
        )
          continue;
        await NodeFSP.rmdir(volume);
      }
      // rmdir never removes content and refuses a live mount point.
      if ((await plain(owner)) !== inode) continue;
      await NodeFSP.rmdir(owner);
      removed++;
    } catch {
      // An unreadable, changed or occupied directory is retained.
    }
  }
  return keep();
}

/**
 * Remove dead-owner job scratch under owner locks, unselected Actions attempts and killed
 * .jones-stage-* copies. Compact released job evidence into the released ledger. Reclaim empty
 * DMG mount and extraction scratch once detach is proved; retain everything unproved.
 */
export async function sweepPreparationLeftovers(input: {
  readonly baseDir: string;
  readonly cacheRoot: string;
  readonly keepJob: string;
  readonly mountInventory?: MountInventory;
  readonly compactionBudgetMs?: number;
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

  await checkPreparationHistory(baseDir);
  await checkJobsDirectory(baseDir);
  const jobs = preparationJobsDirectory(baseDir);
  for (const name of await names(jobs)) {
    if (name === input.keepJob) continue;
    if (!isPreparationJobId(name)) {
      retained += 1;
      continue;
    }
    try {
      await withQualifiedRuntimeLock(baseDir, preparationJobLock(name), async () => {
        const scratch = await jobScratchIdentity(baseDir, name);
        const release = scratch && (await preparationLifecycle(baseDir, name).release());
        if (
          (release !== "released" && release !== "not-started") ||
          scratch !== (await jobScratchIdentity(baseDir, name))
        ) {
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
      unresolved = true;
      if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy") {
        retained += 1;
        if (retainedJobIds.length < 64) retainedJobIds.push(name);
      }
      // Its owner removed it first.
      else if ((cause as NodeJS.ErrnoException).code !== "ENOENT") failed += 1;
    }
  }

  const released: string[] = [];
  const remainingJobs = new Set(await names(jobs));
  for (const id of await preparationLifecycleJobIds(baseDir)) {
    if (id === input.keepJob) continue;
    if (await readTerminalRelease(baseDir, id)) {
      if (!remainingJobs.has(id)) released.push(id);
      continue;
    }
    try {
      const release = await withQualifiedRuntimeLock(baseDir, preparationJobLock(id), () =>
        preparationLifecycle(baseDir, id).release(),
      );
      if (release !== "released" && release !== "not-started") unresolved = true;
    } catch {
      unresolved = true;
    }
  }
  // Proven-released evidence is independent of any unresolved job and its shared scratch.
  const compaction = await compactReleasedJobs({
    baseDir,
    released,
    keepJob: input.keepJob,
    ...(input.compactionBudgetMs === undefined ? {} : { budgetMs: input.compactionBudgetMs }),
  });
  // Counts describe scratch; compaction moves evidence, so only its failures are reported.
  failed += compaction.failed;
  // A descendant can outlive both locks and still write shared download/runtime scratch.
  if (unresolved || compaction.failed)
    return { removed, retained, failed, removedJobIds, retainedJobIds };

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

  try {
    // Exclude new adoption while checking durable intent and the attachment inventory.
    const scratch = await withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", () =>
      reclaimDetachedScratch(
        NodePath.join(baseDir, "runtime"),
        compaction.retained || [...remainingJobs].some((name) => name !== input.keepJob)
          ? async () => undefined
          : (input.mountInventory ??
              // oxlint-disable-next-line t3code/no-global-process-runtime -- The worker runs outside any Effect runtime.
              hostMountInventory(process.platform)),
      ),
    );
    removed += scratch.removed;
    retained += scratch.retained;
  } catch {
    for (const name of await names(NodePath.join(baseDir, "runtime")))
      if (DMG_MOUNT.test(name) || EXTRACT.test(name)) retained += 1;
  }
  return { removed, retained, failed, removedJobIds, retainedJobIds };
}
