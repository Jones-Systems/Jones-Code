// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Detached launcher boundary uses Node built-ins.
// Old installed builds: propose which ones nothing uses, and remove them only while the owner's
// Install retention setting is Retire. A build stays unless every possible user was read and ruled
// out. Removal moves the build out of `versions` first, so a crash never leaves half a build there.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  decodeServiceState,
  isExactServiceVersion,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  type ServiceState,
} from "../../cloud/serviceProtocol.ts";
import { stageSelectionReferences } from "../updates/stagedSelection.ts";
import {
  bundleFileSystem,
  readStagedQualifiedReceipt,
  withQualifiedRuntimeLock,
} from "./qualifiedRuntime.ts";
import { hostBuildConsumers, type BuildConsumerSource } from "./runtimeBuildConsumers.ts";
import { listStageReservations } from "./stageStorage.ts";

export const RUNTIME_RETENTION_PLAN_FILE = "jones-runtime-retention-plan.json";
/** Builds on their way out. Same filesystem as `versions`, and no launcher or command looks here. */
export const RETIRED_BUILDS_DIRECTORY = "jones-retired-builds";
const SENTINEL = ".install-complete";
/** Another installer may have just published a build it has not pointed anything at yet. */
const RECENT_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 10_000;

export type BuildKeepReason =
  | "active"
  | "rollback"
  | "update"
  | "staged"
  | "launcher"
  | "service"
  | "command"
  | "process"
  | "recent"
  | "unrecognized"
  | "unknown-user";

export interface RuntimeRetentionPlan {
  readonly protocol: 2;
  readonly operation: "runtime-staging-retention";
  readonly mode: "propose" | "retire";
  readonly checkedAt: string;
  readonly candidates: ReadonlyArray<{ readonly version: string; readonly bytes: number }>;
  readonly reclaimableBytes: number;
  readonly held: ReadonlyArray<{
    readonly version: string;
    readonly reasons: ReadonlyArray<BuildKeepReason>;
  }>;
  /** Why nothing could be offered: a possible user of the builds could not be read. */
  readonly unknown?: string;
}

export interface RuntimeRetentionInput {
  readonly baseDir: string;
  /** The launcher that runs this check. It must stay startable. */
  readonly launcherVersion: string;
  readonly consumers?: BuildConsumerSource;
  readonly now?: number;
}

export interface RuntimeRetentionResult {
  readonly plan: RuntimeRetentionPlan;
  /** Builds moved out of `versions` by this check. */
  readonly retired: ReadonlyArray<string>;
  /** Builds an interrupted check had moved, now back in place. */
  readonly restored: ReadonlyArray<string>;
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function ownedDirectory(path: string) {
  const info = await NodeFSP.lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (await NodeFSP.realpath(path)) !== path
  )
    throw new Error(`${path} is not a directory this user owns, or is reached through a link.`);
  return info;
}

/** Entry names; none when the directory does not exist. */
async function entries(path: string): Promise<ReadonlyArray<string>> {
  try {
    await ownedDirectory(path);
    const names = (await NodeFSP.readdir(path)).sort();
    if (names.length > MAX_ENTRIES) throw new Error(`${path} has too many entries to check.`);
    return names;
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

async function ownedText(path: string): Promise<string | undefined> {
  let file: NodeFSP.FileHandle;
  try {
    file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 1024 * 1024)
      throw new Error(`${path} is not a bounded file this user owns.`);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

async function ownedJson(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await ownedText(path);
  if (text === undefined) return undefined;
  const value = recordOf(JSON.parse(text));
  if (value === undefined) throw new Error(`${path} is not a record.`);
  return value;
}

async function syncDirectory(path: string) {
  const directory = await NodeFSP.open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function retentionMode(baseDir: string): Promise<"propose" | "retire"> {
  const settings = await ownedJson(NodePath.join(baseDir, "userdata", "settings.json"));
  const mode = recordOf(settings?.storageCleanup)?.installRetention ?? "propose";
  if (mode !== "propose" && mode !== "retire")
    throw new Error("The Install retention setting is not one this version knows.");
  return mode;
}

type Keep = (reason: BuildKeepReason, ...sources: ReadonlyArray<string | undefined>) => void;

/** Update operations: the build the running one replaced, and both builds of an unsettled one. */
async function keepOperations(baseDir: string, state: ServiceState, keep: Keep) {
  const directory = NodePath.join(baseDir, "runtime", "jones-update-operations");
  const rollback = new Set<string>();
  // After a failed update the state names only the running build, so history finds its predecessor.
  if (state.update?.status === "committed") rollback.add(state.update.fromVersion);
  for (const name of await entries(directory)) {
    if (!name.endsWith(".json") || name.endsWith(".outcome.json")) continue;
    const reserved = recordOf((await ownedJson(NodePath.join(directory, name)))?.binding);
    const outcome = await ownedJson(
      NodePath.join(directory, name.replace(/\.json$/, ".outcome.json")),
    );
    const { currentVersion, targetVersion } = reserved ?? {};
    if (typeof currentVersion !== "string" || typeof targetVersion !== "string")
      throw new Error(`${NodePath.join(directory, name)} names no builds.`);
    if (outcome?.status === "committed") {
      if (targetVersion === state.activeVersion) rollback.add(currentVersion);
    } else if (outcome?.status !== "rolled-back" && outcome?.status !== "rejected") {
      const settled = await ownedJson(
        NodePath.join(baseDir, "runtime", "jones-update-settlements", name),
      );
      if (settled === undefined) keep("update", currentVersion, targetVersion);
    }
  }
  if (rollback.size === 0)
    throw new Error("No update record says which build the running one replaced.");
  keep("rollback", ...rollback);
  return rollback;
}

/** Downloads waiting to install, in either storage mode, and both sides of a replacement. */
async function keepStaged(
  baseDir: string,
  state: ServiceState,
  rollback: ReadonlySet<string>,
  keep: Keep,
) {
  keep("staged", ...(await listStageReservations(baseDir)).map((entry) => entry.version));
  // Every past version leaves its selection behind. Only a build that can run again reads its own.
  const { referenced } = await stageSelectionReferences(
    baseDir,
    ({ activeVersion }) => activeVersion === state.activeVersion || rollback.has(activeVersion),
  );
  for (const handle of referenced)
    keep("staged", (await readStagedQualifiedReceipt(baseDir, handle)).receipt.version);
}

/** The launcher that runs this, the one it hands over to, and every link or copy it can start. */
async function keepLauncher(baseDir: string, launcherVersion: string, keep: Keep) {
  const runtime = NodePath.join(baseDir, "runtime");
  keep("launcher", launcherVersion, await NodeFSP.realpath(process.execPath));
  keep("launcher", await ownedText(NodePath.join(runtime, "service-launcher", SENTINEL)));
  const pointer = NodePath.join(runtime, "launcher");
  for (const name of await entries(pointer)) {
    const path = NodePath.join(pointer, name);
    const info = await NodeFSP.lstat(path);
    if (info.isSymbolicLink()) keep("launcher", await NodeFSP.readlink(path));
    else if (info.isFile()) keep("launcher", await ownedText(path));
  }
  const handoff = NodePath.join(pointer, "handoff");
  if ((await entries(handoff)).includes("latest")) {
    const name = await NodeFSP.readlink(NodePath.join(handoff, "latest"));
    const receipt = await ownedText(NodePath.join(handoff, NodePath.basename(name)));
    if (receipt === undefined) throw new Error("The launcher handoff record is missing.");
    keep("launcher", receipt);
  }
  // An unfinished host setup can still start the builds it names.
  for (const name of ["jones-host-adoption.json", "jones-system-adoption.json"]) {
    const adoption = await ownedJson(NodePath.join(runtime, name));
    if (adoption !== undefined && adoption.status !== "applied")
      keep("launcher", JSON.stringify(adoption));
  }
}

/** Disk space a build uses. Refuses one that holds another user's files or another filesystem. */
async function buildBytes(path: string, dev: number): Promise<number> {
  const fs = bundleFileSystem().promises;
  let total = 0;
  for (const name of await fs.readdir(path)) {
    const child = NodePath.join(path, name);
    const info = await fs.lstat(child);
    if (info.dev !== dev || info.uid !== process.getuid?.())
      throw new Error(`${child} does not belong to this build.`);
    total += info.blocks * 512 + (info.isDirectory() ? await buildBytes(child, dev) : 0);
  }
  return total;
}

async function writePlan(runtime: string, plan: RuntimeRetentionPlan) {
  const path = NodePath.join(runtime, RUNTIME_RETENTION_PLAN_FILE);
  const scratch = `${path}.${NodeCrypto.randomUUID()}`;
  try {
    const file = await NodeFSP.open(scratch, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(plan)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(scratch, path);
    await syncDirectory(runtime);
  } finally {
    await NodeFSP.rm(scratch, { force: true });
  }
}

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    (error: unknown) => {
      if (absent(error)) return false;
      throw error;
    },
  );

/**
 * A build still carrying its sentinel was moved but never condemned, so it goes back. Without the
 * sentinel its removal was already decided, and `removeRetiredBuilds` finishes it.
 */
async function restoreInterrupted(runtime: string): Promise<ReadonlyArray<string>> {
  const retired = NodePath.join(runtime, RETIRED_BUILDS_DIRECTORY);
  const versions = NodePath.join(runtime, "versions");
  const restored: string[] = [];
  for (const name of await entries(retired)) {
    const from = NodePath.join(retired, name);
    if (!isExactServiceVersion(name) || !(await exists(NodePath.join(from, SENTINEL)))) continue;
    if (await exists(NodePath.join(versions, name))) continue;
    await NodeFSP.rename(from, NodePath.join(versions, name));
    restored.push(name);
  }
  if (restored.length > 0) {
    await syncDirectory(versions);
    await syncDirectory(retired);
  }
  return restored;
}

/**
 * Writes the plan and, in Retire mode, moves its candidates out of `versions`. The caller owns
 * service-launcher-lock; this takes the nested qualified-runtime-lock, so no download, install or
 * other cleanup runs meanwhile. The slow part, deleting files, is `removeRetiredBuilds`.
 */
export async function reviewRuntimeBuilds(
  input: RuntimeRetentionInput,
): Promise<RuntimeRetentionResult> {
  const { baseDir, launcherVersion } = input;
  const consumers = input.consumers ?? hostBuildConsumers();
  const now = input.now ?? Date.now();
  return withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", async () => {
    const runtime = NodePath.join(baseDir, "runtime");
    const versions = NodePath.join(runtime, "versions");
    const { dev } = await ownedDirectory(runtime);
    const mode = await retentionMode(baseDir);
    const restored = await restoreInterrupted(runtime);

    const builds = new Map<string, Set<BuildKeepReason>>();
    for (const name of await entries(versions)) {
      const reasons = new Set<BuildKeepReason>();
      builds.set(name, reasons);
      const path = NodePath.join(versions, name);
      const info = await NodeFSP.lstat(path);
      const sentinel = NodePath.join(path, SENTINEL);
      if (
        !isExactServiceVersion(name) ||
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        info.dev !== dev ||
        (await ownedText(sentinel).catch(() => undefined))?.trim() !== name
      )
        reasons.add("unrecognized");
      // A clock that ran ahead leaves a future time, which is not old either.
      else if (now - Math.max(info.mtimeMs, (await NodeFSP.lstat(sentinel)).mtimeMs) < RECENT_MS)
        reasons.add("recent");
    }
    // Containing the version anywhere keeps the build. A longer version that starts the same also
    // matches, which only ever keeps more.
    const keep: Keep = (reason, ...sources) => {
      for (const [version, reasons] of builds)
        if (sources.some((source) => source?.includes(version) === true)) reasons.add(reason);
    };
    const open = () => [...builds].filter(([, reasons]) => reasons.size === 0);
    let unknown: string | undefined;
    try {
      const state = decodeServiceState(await ownedJson(NodePath.join(runtime, SERVICE_STATE_FILE)));
      if (state === undefined) throw new Error("The service state is missing or not understood.");
      if (state.update?.status === "pending") throw new Error("An update is being installed.");
      if (await exists(NodePath.join(runtime, "jones-active-install.json")))
        throw new Error("The desktop app manages the builds in this folder.");
      keep("active", state.activeVersion);
      keep("update", state.update?.fromVersion, state.update?.targetVersion);
      keep("update", await ownedText(NodePath.join(runtime, SERVICE_RESTART_PENDING_FILE)));
      const rollback = await keepOperations(baseDir, state, keep);
      await keepStaged(baseDir, state, rollback, keep);
      await keepLauncher(baseDir, launcherVersion, keep);
      // Reading the whole host is the slow part, so skip it when nothing is left to offer.
      if (open().length > 0) {
        keep("service", ...(await consumers.services()));
        keep("command", ...(await consumers.commands(baseDir)));
        keep("process", ...(await consumers.processes()));
      }
    } catch (error) {
      unknown = messageOf(error);
      for (const [, reasons] of open()) reasons.add("unknown-user");
    }

    const candidates: Array<{ version: string; bytes: number }> = [];
    for (const [version, reasons] of open())
      try {
        const bytes = await buildBytes(NodePath.join(versions, version), dev);
        candidates.push({ version, bytes });
      } catch {
        reasons.add("unrecognized");
      }
    const plan: RuntimeRetentionPlan = {
      protocol: 2,
      operation: "runtime-staging-retention",
      mode,
      checkedAt: new Date(now).toISOString(),
      candidates,
      reclaimableBytes: candidates.reduce((total, { bytes }) => total + bytes, 0),
      held: [...builds]
        .filter(([, reasons]) => reasons.size > 0)
        .map(([version, reasons]) => ({ version, reasons: [...reasons] })),
      ...(unknown === undefined ? {} : { unknown }),
    };
    // The record of what goes comes first. If the disk cannot hold it, nothing is removed.
    await writePlan(runtime, plan);
    const retired =
      mode === "retire" && candidates.length > 0
        ? await retireBuilds(runtime, candidates, consumers)
        : [];
    return { plan, retired, restored };
  });
}

/** Moves, checks again, then condemns. A move needs no free space and is undone by moving back. */
async function retireBuilds(
  runtime: string,
  candidates: RuntimeRetentionPlan["candidates"],
  consumers: BuildConsumerSource,
): Promise<ReadonlyArray<string>> {
  const versions = NodePath.join(runtime, "versions");
  const retired = NodePath.join(runtime, RETIRED_BUILDS_DIRECTORY);
  await makePrivateDirectory(retired, { recursive: true });
  await ownedDirectory(retired);
  const moved: string[] = [];
  for (const { version } of candidates) {
    // An unfinished removal of the same version still holds this name; the next check retries.
    if (await exists(NodePath.join(retired, version))) continue;
    await NodeFSP.rename(NodePath.join(versions, version), NodePath.join(retired, version));
    moved.push(version);
  }
  await syncDirectory(retired);
  await syncDirectory(versions);
  // Nothing can start these builds any more, so this list can no longer go stale.
  const running = await consumers.processes().catch(() => undefined);
  const gone: string[] = [];
  for (const version of moved) {
    if (running === undefined || running.some((entry) => entry.includes(version))) {
      await NodeFSP.rename(NodePath.join(retired, version), NodePath.join(versions, version));
      continue;
    }
    await NodeFSP.unlink(NodePath.join(retired, version, SENTINEL));
    gone.push(version);
  }
  await syncDirectory(versions);
  await syncDirectory(retired);
  return gone;
}

/**
 * Deletes condemned builds, including ones an earlier run did not finish. It needs no lock: a
 * build without its sentinel is never moved back, and nothing looks for builds in this folder.
 */
export async function removeRetiredBuilds(
  baseDir: string,
  shouldStop: () => boolean = () => false,
): Promise<{ readonly removed: ReadonlyArray<string>; readonly failed: ReadonlyArray<string> }> {
  const removed: string[] = [];
  const failed: string[] = [];
  const retired = NodePath.join(baseDir, "runtime", RETIRED_BUILDS_DIRECTORY);
  for (const name of await entries(retired)) {
    if (shouldStop() || (await retentionMode(baseDir)) !== "retire") break;
    const path = NodePath.join(retired, name);
    if (!isExactServiceVersion(name) || (await exists(NodePath.join(path, SENTINEL)))) continue;
    try {
      await ownedDirectory(path);
      await bundleFileSystem().promises.rm(path, { recursive: true });
      removed.push(name);
    } catch {
      failed.push(name);
    }
  }
  if (removed.length > 0) await syncDirectory(retired);
  return { removed, failed };
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/**
 * The launcher's whole cleanup. It never fails its caller, and resolves before files are deleted so
 * that a long removal cannot delay an update or a restart. `removal` settles when they are gone.
 */
export async function runRuntimeRetention(
  input: RuntimeRetentionInput & {
    readonly log: (line: string) => void;
    readonly shouldStop?: () => boolean;
  },
): Promise<{ readonly removal: Promise<void> }> {
  const log = (text: string) => input.log(`[service-launcher] Old builds: ${text}\n`);
  try {
    const { plan, retired, restored } = await reviewRuntimeBuilds(input);
    if (restored.length > 0) log(`put back after an interrupted check: ${restored.join(", ")}.`);
    if (plan.unknown !== undefined) log(`all kept. ${plan.unknown}`);
    else if (plan.mode === "propose" && plan.candidates.length > 0)
      log(
        `${plan.candidates.length} (${gigabytes(plan.reclaimableBytes)}) can be removed. ` +
          "Nothing is removed until Install retention is set to Retire in Settings.",
      );
    if (retired.length > 0) log(`removing ${retired.join(", ")}.`);
  } catch (error) {
    log(`all kept. The check did not finish: ${messageOf(error)}`);
  }
  const removal = removeRetiredBuilds(input.baseDir, input.shouldStop).then(
    ({ removed, failed }) => {
      if (removed.length > 0) log(`removed ${removed.join(", ")}.`);
      if (failed.length > 0) log(`will try again to remove ${failed.join(", ")}.`);
    },
    (error: unknown) => log(`removal stopped: ${messageOf(error)}`),
  );
  return { removal };
}
