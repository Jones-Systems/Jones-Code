// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- server code uses Node built-ins directly; reads the host wall clock deliberately
// The updater runs on the Promise boundary; this record is written beside the capability receipt.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  JonesUpdateProgress,
  type JonesUpdateProgressStep,
  type JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";

type ProgressPhase = JonesUpdateProgress["phase"];
type CatalogStep = { readonly key: string; readonly label: string; readonly phase: ProgressPhase };

/**
 * The server-declared step catalogs. Each install step maps to one step the qualified install
 * already reports (`cloud/selfUpdate.ts`); `restart` starts when the launcher accepts the handoff
 * and `confirm-restart` is settled by the next server from the launcher's startup outcome.
 */
export const DOWNLOAD_PROGRESS_STEPS: ReadonlyArray<CatalogStep> = [
  { key: "download", label: "Downloading the selected build", phase: "download" },
  { key: "verify-stage", label: "Verifying and staging the download", phase: "verify" },
];
export const INSTALL_PROGRESS_STEPS: ReadonlyArray<CatalogStep> = [
  { key: "mark-threads", label: "Marking running threads for continuation", phase: "prep" },
  { key: "verify-runtime", label: "Verifying the selected runtime", phase: "prep" },
  { key: "startup-readiness", label: "Checking startup readiness", phase: "prep" },
  { key: "capture-continuity", label: "Capturing update continuity", phase: "prep" },
  { key: "launcher-handoff", label: "Handing off to the native launcher", phase: "install" },
  { key: "restart", label: "Restarting into the new runtime", phase: "install" },
  { key: "confirm-restart", label: "Confirming the runtime after restart", phase: "verify" },
];

/** The step names the qualified install reports, mapped to catalog keys. */
export const INSTALL_REPORTED_STEP = {
  marking: "mark-threads",
  verifying: "verify-runtime",
  preflight: "startup-readiness",
  capturing: "capture-continuity",
  handoff: "launcher-handoff",
} as const;
export type InstallReportedStep = keyof typeof INSTALL_REPORTED_STEP;

const MAX_MESSAGE = 240;
const MAX_RECORD_BYTES = 4096;

function catalog(kind: JonesUpdateProgress["kind"], continueRunningThreads: boolean) {
  if (kind === "download") return DOWNLOAD_PROGRESS_STEPS;
  return continueRunningThreads
    ? INSTALL_PROGRESS_STEPS
    : INSTALL_PROGRESS_STEPS.filter((step) => step.key !== "mark-threads");
}

function phaseOf(kind: JonesUpdateProgress["kind"], key: string): ProgressPhase {
  return (
    (kind === "download" ? DOWNLOAD_PROGRESS_STEPS : INSTALL_PROGRESS_STEPS).find(
      (step) => step.key === key,
    )?.phase ?? "prep"
  );
}

export function startProgress(
  kind: JonesUpdateProgress["kind"],
  now: string,
  options: { readonly operationId?: string; readonly continueRunningThreads?: boolean } = {},
): JonesUpdateProgress {
  const steps = catalog(kind, options.continueRunningThreads === true);
  const first = steps[0]!;
  return {
    schema: 1,
    kind,
    ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
    phase: first.phase,
    stepIndex: 1,
    stepCount: steps.length,
    stepKey: first.key,
    stepLabel: first.label,
    stepStartedAt: now,
    startedAt: now,
    updatedAt: now,
    reportedAt: now,
    steps: steps.map((step, index) => ({
      key: step.key,
      label: step.label,
      ...(index === 0 ? { startedAt: now } : {}),
    })),
  };
}

function terminal(progress: JonesUpdateProgress | undefined): boolean {
  return progress === undefined || progress.phase === "done" || progress.phase === "failed";
}

/** Ends the current step and starts `key`. Unknown, repeated or backward steps change nothing. */
export function advanceProgress(
  progress: JonesUpdateProgress | undefined,
  key: string,
  now: string,
): JonesUpdateProgress | undefined {
  if (progress === undefined || terminal(progress)) return progress;
  const steps = progress.steps ?? [];
  const index = steps.findIndex((step) => step.key === key);
  if (index < 0 || index + 1 <= progress.stepIndex) return progress;
  return {
    ...progress,
    phase: phaseOf(progress.kind, key),
    stepIndex: index + 1,
    stepKey: key,
    stepLabel: steps[index]!.label,
    stepStartedAt: now,
    updatedAt: now,
    reportedAt: now,
    steps: steps.map((step, position): JonesUpdateProgressStep => {
      if (position === progress.stepIndex - 1 && step.endedAt === undefined)
        return { ...step, endedAt: now };
      if (position === index) return { key: step.key, label: step.label, startedAt: now };
      return step;
    }),
  };
}

export function withOperationId(
  progress: JonesUpdateProgress | undefined,
  operationId: string | undefined,
): JonesUpdateProgress | undefined {
  if (progress === undefined || operationId === undefined || progress.operationId !== undefined)
    return progress;
  return { ...progress, operationId: operationId.slice(0, 128) };
}

/** Finishes the record at its last step. */
export function completeProgress(
  progress: JonesUpdateProgress | undefined,
  now: string,
): JonesUpdateProgress | undefined {
  if (progress === undefined || terminal(progress)) return progress;
  const steps = progress.steps ?? [];
  const last = steps.at(-1);
  const advanced =
    last === undefined || last.key === progress.stepKey
      ? progress
      : advanceProgress(progress, last.key, now)!;
  return {
    ...advanced,
    phase: "done",
    updatedAt: now,
    reportedAt: now,
    steps: (advanced.steps ?? []).map((step) =>
      step.startedAt !== undefined && step.endedAt === undefined ? { ...step, endedAt: now } : step,
    ),
  };
}

export function progressErrorCode(message: string, fallback: string): string {
  const prefix = /^([a-z][a-z0-9-]{0,63}):\s/.exec(message)?.[1];
  return prefix ?? fallback;
}

/** Marks the current step failed. A finished record is never reopened. */
export function failProgress(
  progress: JonesUpdateProgress | undefined,
  now: string,
  message: string,
  code: string = progressErrorCode(message, `${progress?.kind ?? "update"}-failed`),
): JonesUpdateProgress | undefined {
  if (progress === undefined || terminal(progress)) return progress;
  return {
    ...progress,
    phase: "failed",
    updatedAt: now,
    reportedAt: now,
    error: { code, message: message.slice(0, MAX_MESSAGE) },
    steps: (progress.steps ?? []).map((step, position) =>
      position === progress.stepIndex - 1 && step.endedAt === undefined
        ? { ...step, endedAt: now }
        : step,
    ),
  };
}

/**
 * Stamps a served state's current record and history entries with the host clock at response
 * time, so a client cancels clock skew for each of them the same way.
 */
export function stampProgressReportedAt<S extends JonesUpdateState | null>(
  state: S,
  nowMs: number,
): S {
  if (state === null || (state.progress === undefined && state.progressHistory === undefined))
    return state;
  const reportedAt = new Date(nowMs).toISOString();
  return {
    ...state,
    ...(state.progress === undefined ? {} : { progress: { ...state.progress, reportedAt } }),
    ...(state.progressHistory === undefined
      ? {}
      : { progressHistory: state.progressHistory.map((entry) => ({ ...entry, reportedAt })) }),
  };
}

export interface ProgressStartupOutcome {
  readonly status: "committed" | "rolled-back" | "failed";
  readonly id: string;
  readonly reason?: string;
}

/**
 * Settles a record left by the previous server. Any unfinished record belongs to a process that
 * has exited; an install record is finished from the launcher's outcome for the same operation.
 */
export function reconcileProgressAtStartup(
  record: JonesUpdateProgress | undefined,
  outcome: ProgressStartupOutcome | undefined,
  nowMs: number,
): JonesUpdateProgress | undefined {
  if (record === undefined) return record;
  const now = new Date(nowMs).toISOString();
  const matched =
    record.kind === "install" &&
    outcome !== undefined &&
    (record.operationId === outcome.id ||
      (record.operationId === undefined && record.stepKey === "restart"));
  const provisional =
    record.phase === "failed" &&
    ((record.error?.code === "outcome-unavailable" &&
      (record.stepKey === "restart" || record.stepKey === "launcher-handoff")) ||
      (record.error?.code === "install-failed" && record.stepKey === "launcher-handoff") ||
      record.error?.code === "interrupted") &&
    record.operationId !== undefined &&
    record.operationId === outcome?.id &&
    matched;
  if (terminal(record) && !provisional) return record;
  if (!matched) {
    const restarting = record.stepKey === "restart";
    return failProgress(
      record,
      now,
      restarting
        ? "The server restarted, but the launcher reported no outcome for this install."
        : "The server restarted before this step finished.",
      restarting ? "outcome-unavailable" : "interrupted",
    );
  }
  const { error: _error, ...previous } = record;
  const pending = provisional ? { ...previous, phase: "install" as const } : record;
  const confirming = advanceProgress(pending, "confirm-restart", now) ?? pending;
  if (outcome.status === "committed") return completeProgress(confirming, now);
  return failProgress(
    confirming,
    now,
    outcome.reason ??
      (outcome.status === "rolled-back"
        ? "The launcher rolled back to the previous runtime."
        : "The launcher could not start the new runtime."),
    outcome.status === "rolled-back" ? "rolled-back" : "launcher-failed",
  );
}

const decodeProgress = Schema.decodeUnknownOption(JonesUpdateProgress);

function progressPath(baseDir: string) {
  return NodePath.join(baseDir, "runtime", "jones-update-progress.json");
}

function encodeBounded(progress: JonesUpdateProgress): string | undefined {
  const full = `${JSON.stringify(progress)}\n`;
  if (new TextEncoder().encode(full).byteLength <= MAX_RECORD_BYTES) return full;
  const { steps: _steps, ...compact } = progress;
  const smaller = `${JSON.stringify(compact)}\n`;
  return new TextEncoder().encode(smaller).byteLength <= MAX_RECORD_BYTES ? smaller : undefined;
}

/** Atomically replaces the record: owner-only scratch, fsync, rename. Oversized records are skipped. */
export async function publishJonesUpdateProgress(
  baseDir: string,
  progress: JonesUpdateProgress,
): Promise<void> {
  const body = encodeBounded(progress);
  if (body === undefined) return;
  const directory = NodePath.join(baseDir, "runtime");
  await makePrivateDirectory(directory, { recursive: true });
  const scratch = NodePath.join(directory, `.jones-progress-${NodeCrypto.randomUUID()}`);
  const handle = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    await NodeFSP.rename(scratch, progressPath(baseDir));
  } finally {
    await handle.close();
    await NodeFSP.rm(scratch, { force: true });
  }
}

/** Reads an owner-only, bounded, valid record; anything else reads as absent. */
export async function readJonesUpdateProgress(
  baseDir: string,
): Promise<JonesUpdateProgress | undefined> {
  const handle = await NodeFSP.open(
    progressPath(baseDir),
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== NodeOS.userInfo().uid ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > MAX_RECORD_BYTES
    )
      return undefined;
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || (await handle.stat()).size !== stat.size)
      throw new Error("Progress record changed during read.");
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    const decoded = decodeProgress(parsed);
    return Option.getOrUndefined(decoded);
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

const MAX_HISTORY_ENTRIES = 4;
/** Whole-file cap; the oldest entries go first, then step lists. */
const MAX_HISTORY_BYTES = 12 * 1024;
const encoder = new TextEncoder();

function historyPath(baseDir: string) {
  return NodePath.join(baseDir, "runtime", "jones-update-progress-history.json");
}

function serializedBytes(value: unknown): number {
  return encoder.encode(`${JSON.stringify(value)}\n`).byteLength;
}

function historyBody(entries: readonly JonesUpdateProgress[]) {
  return { schema: 1, entries };
}

function withoutSteps(entry: JonesUpdateProgress): JonesUpdateProgress {
  const { steps: _steps, ...compact } = entry;
  return compact;
}

/**
 * Adds one finished record to the archive: newest first, at most four, one per operation (the
 * newer snapshot replaces the older), within `MAX_HISTORY_BYTES`. A record with no operation id
 * cannot be matched to a plan, so it is never kept.
 */
export function archiveProgress(
  history: readonly JonesUpdateProgress[],
  record: JonesUpdateProgress | undefined,
): readonly JonesUpdateProgress[] {
  if (record?.operationId === undefined) return history;
  // An oversized single record loses its step list before it competes for space.
  const entry = serializedBytes(record) <= MAX_RECORD_BYTES ? record : withoutSteps(record);
  if (serializedBytes(entry) > MAX_RECORD_BYTES) return history;
  let kept = [
    entry,
    ...history.filter((existing) => existing.operationId !== record.operationId),
  ].slice(0, MAX_HISTORY_ENTRIES);
  while (kept.length > 1 && serializedBytes(historyBody(kept)) > MAX_HISTORY_BYTES)
    kept = kept.slice(0, -1);
  if (serializedBytes(historyBody(kept)) > MAX_HISTORY_BYTES) kept = kept.map(withoutSteps);
  return serializedBytes(historyBody(kept)) > MAX_HISTORY_BYTES ? history : kept;
}

/** The archive as served: never the operation the state is currently reporting. */
export function servedProgressHistory(
  history: readonly JonesUpdateProgress[],
  activeOperationId: string | undefined,
): readonly JonesUpdateProgress[] {
  return history.filter((entry) => entry.operationId !== activeOperationId);
}

/** Atomically replaces the history file with the same owner-only discipline as the record. */
export async function publishJonesUpdateProgressHistory(
  baseDir: string,
  entries: readonly JonesUpdateProgress[],
): Promise<void> {
  const body = `${JSON.stringify(historyBody(entries))}\n`;
  if (encoder.encode(body).byteLength > MAX_HISTORY_BYTES) return;
  const directory = NodePath.join(baseDir, "runtime");
  await makePrivateDirectory(directory, { recursive: true });
  const scratch = NodePath.join(directory, `.jones-progress-history-${NodeCrypto.randomUUID()}`);
  const handle = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    await NodeFSP.rename(scratch, historyPath(baseDir));
  } finally {
    await handle.close();
    await NodeFSP.rm(scratch, { force: true });
  }
}

/**
 * Reads the owner-only, bounded archive. Entries decode individually, so one bad entry costs
 * only itself; anything else about the file reads as an empty archive.
 */
export async function readJonesUpdateProgressHistory(
  baseDir: string,
): Promise<readonly JonesUpdateProgress[]> {
  const handle = await NodeFSP.open(
    historyPath(baseDir),
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (handle === undefined) return [];
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== NodeOS.userInfo().uid ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > MAX_HISTORY_BYTES
    )
      return [];
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || (await handle.stat()).size !== stat.size)
      throw new Error("Progress record changed during read.");
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    const entries =
      typeof parsed === "object" && parsed !== null && "entries" in parsed
        ? (parsed as { readonly entries: unknown }).entries
        : undefined;
    if (!Array.isArray(entries)) return [];
    // Oldest first, so each archive call leaves the newest in front.
    return [...entries]
      .reverse()
      .reduce<readonly JonesUpdateProgress[]>(
        (kept, entry) => archiveProgress(kept, Option.getOrUndefined(decodeProgress(entry))),
        [],
      );
  } catch {
    return [];
  } finally {
    await handle.close();
  }
}

/** A record that was replaced before it finished ended without an outcome; it is not running. */
function settleReplaced(record: JonesUpdateProgress, now: string): JonesUpdateProgress {
  return (
    failProgress(
      record,
      now,
      "This step was replaced by a newer operation before it finished.",
      "interrupted",
    ) ?? record
  );
}

/**
 * The bounded archive of finished records, in memory and on disk. Hosts older than this feature
 * keep only `jones-update-progress.json`, which this never touches.
 */
export function createProgressHistory(
  baseDir: string,
  initial: readonly JonesUpdateProgress[] = [],
  write: typeof publishJonesUpdateProgressHistory = publishJonesUpdateProgressHistory,
) {
  let entries = initial;
  let writes = Promise.resolve();
  const commit = (next: readonly JonesUpdateProgress[]) => {
    if (JSON.stringify(next) === JSON.stringify(entries)) return;
    entries = next;
    writes = writes.catch(() => {}).then(() => write(baseDir, next));
    void writes.catch(() => {});
  };
  return {
    entries: (): readonly JonesUpdateProgress[] => entries,
    /** Archives a record that finished, or that a different operation replaced. */
    archive(record: JonesUpdateProgress | undefined, replaced = false): void {
      if (record === undefined || (!replaced && !terminal(record))) return;
      commit(
        archiveProgress(
          entries,
          terminal(record) ? record : settleReplaced(record, new Date().toISOString()),
        ),
      );
    },
    served: (activeOperationId: string | undefined) =>
      servedProgressHistory(entries, activeOperationId),
    flushed: (): Promise<void> => writes.catch(() => {}),
  };
}

function sameRecord(left: JonesUpdateProgress | undefined, right: JonesUpdateProgress): boolean {
  if (left === undefined) return false;
  const { reportedAt: _left, ...a } = left;
  const { reportedAt: _right, ...b } = right;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Persists each changed record in order. Writes are best effort: a failed write never fails or
 * delays the update that produced it. A finished record, and an unfinished one that a different
 * operation replaces, also enters the archive.
 */
export function createProgressRecorder(
  baseDir: string,
  write: typeof publishJonesUpdateProgress = publishJonesUpdateProgress,
  history: ReturnType<typeof createProgressHistory> = createProgressHistory(baseDir),
) {
  let last: JonesUpdateProgress | undefined;
  let writes = Promise.resolve();
  return {
    persist(state: Pick<JonesUpdateState, "progress">): void {
      const progress = state.progress;
      if (progress === undefined || sameRecord(last, progress)) return;
      if (last !== undefined && last.operationId !== progress.operationId)
        history.archive(last, true);
      last = progress;
      history.archive(progress);
      writes = writes.catch(() => {}).then(() => write(baseDir, progress));
      void writes.catch(() => {});
    },
    /** Settles pending writes; for tests and orderly shutdown. */
    flushed: (): Promise<void> =>
      Promise.all([writes.catch(() => {}), history.flushed()]).then(() => {}),
  };
}
