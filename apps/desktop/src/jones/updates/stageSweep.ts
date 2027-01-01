// oxlint-disable effecttsgo/node-builtin-import -- Read-only listing in the main process; removal stays in the preparation process.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { isValidInstallPlanDocument, closedPlans } from "@t3tools/shared/jones/installPlanStore";
import { planHasLaptopRecoveryDuty } from "@t3tools/client-runtime/jones/install-plan/recovery-duty";
import { JONES_ACTIONS_DOWNLOAD_WORKER_FILE } from "@t3tools/shared/jones/jonesActions";

const HANDLE = /^[a-f0-9]{64}$/;
const MAX_ENTRIES = 1000;
const MAX_PLAN_RECORD_BYTES = 32 * 1024 * 1024;

async function entries(directory: string, device: number): Promise<string[] | undefined> {
  let info;
  try {
    info = await NodeFSP.lstat(directory);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.dev !== device ||
    (await NodeFSP.realpath(directory)) !== directory
  )
    return undefined;
  const names = await NodeFSP.readdir(directory);
  return names.length > MAX_ENTRIES ? undefined : names;
}

/** A read-only hint for dispatch. The worker proves the exact attempt before touching it. */
export async function hasJonesPartialDownloadSweepCandidate(updatesRoot: string): Promise<boolean> {
  const root = NodePath.resolve(updatesRoot);
  const info = await NodeFSP.lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) return false;
  const artifacts = NodePath.join(root, "artifacts");
  const names = await entries(artifacts, info.dev);
  if (!names?.includes("attempts")) return false;
  const attempts = NodePath.join(artifacts, "attempts");
  for (const name of (await entries(attempts, info.dev)) ?? []) {
    if (!/^stage-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const contents = await entries(NodePath.join(attempts, name), info.dev);
    if (
      contents?.includes(JONES_ACTIONS_DOWNLOAD_WORKER_FILE) &&
      !contents.includes("completion.json")
    )
      return true;
  }
  return false;
}

/**
 * Historical stage handles (legacy, indexed or attempt stages under `artifacts/` and `apps/`) that the bounded sweep may offer to the
 * reclaim job. Current and recoverable plans keep their handles;
 * anything unknown offers nothing. The reclaim job's own reference proof decides each removal.
 */
export async function listJonesStageSweepHandles(updatesRoot: string): Promise<string[]> {
  const root = NodePath.resolve(updatesRoot);
  const info = await NodeFSP.lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) return [];
  const handles = new Set<string>();
  for (const kind of ["artifacts", "apps"]) {
    const stageRoot = NodePath.join(root, kind);
    const names = await entries(stageRoot, info.dev);
    if (names === undefined) return [];
    // Legacy stages are handle-named directories at the staging root.
    for (const name of names) if (HANDLE.test(name)) handles.add(name);
    // Published stages are indexed as `completed/<handle>.json`.
    const completed = await entries(NodePath.join(stageRoot, "completed"), info.dev);
    if (completed === undefined) return [];
    for (const name of completed) {
      const handle = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (HANDLE.test(handle)) handles.add(handle);
    }
    // Unindexed attempts hold one handle-named stage each.
    const attempts = NodePath.join(stageRoot, "attempts");
    const attemptNames = await entries(attempts, info.dev);
    if (attemptNames === undefined) return [];
    for (const attempt of attemptNames) {
      const inner = await entries(NodePath.join(attempts, attempt), info.dev);
      if (inner === undefined) return [];
      for (const name of inner) if (HANDLE.test(name)) handles.add(name);
    }
  }
  // The worker may have synced both index removals and crashed before retiring its markers.
  const cleanup = await entries(NodePath.join(root, "stage-cleanup"), info.dev);
  if (cleanup === undefined) return [];
  for (const name of cleanup) {
    const handle = /^(?:apps|artifacts)-([a-f0-9]{64})\.json$/.exec(name)?.[1];
    if (handle) handles.add(handle);
  }
  if (handles.size === 0) return [];
  return (await excludePlanReferences(root, info.dev, handles)).toSorted();
}

/** Recheck in the worker too: ledger retries do not necessarily pass through sweep discovery. */
export async function excludePlanReferences(
  root: string,
  device: number,
  handles: Set<string>,
): Promise<string[]> {
  const plans = NodePath.join(NodePath.dirname(root), "jones-install-plan");
  const journals = await entries(plans, device);
  if (journals === undefined) return [];
  for (const journal of journals) {
    const directory = NodePath.join(plans, journal);
    const names = await entries(directory, device);
    if (names === undefined) return [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = NodePath.join(directory, name);
      const record = await NodeFSP.lstat(file);
      if (
        !record.isFile() ||
        record.dev !== device ||
        record.uid !== process.getuid?.() ||
        record.size > MAX_PLAN_RECORD_BYTES
      )
        return [];
      const raw = await NodeFSP.readFile(file, "utf8");
      const value: unknown = JSON.parse(raw);
      // A verified, archived Laptop install with no outstanding recovery needs only its history.
      const references =
        name === "plan.json" &&
        isValidInstallPlanDocument(value) &&
        value.pendingMigration === undefined
          ? {
              ...value,
              last: null,
              older: closedPlans(value).filter(
                (plan) =>
                  !plan.laptop.gate ||
                  plan.laptop.gateClosed !== undefined ||
                  planHasLaptopRecoveryDuty(plan),
              ),
            }
          : value;
      const text = JSON.stringify(references);
      for (const handle of handles) if (text.includes(handle)) handles.delete(handle);
    }
  }
  return [...handles];
}
