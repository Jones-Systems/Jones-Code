// oxlint-disable effecttsgo/node-builtin-import -- Native watchers and recording identities require Node filesystem metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  getSuperwhisperTargetKey,
  isSuperwhisperKeyInThread,
  superwhisperLossVerdict,
  type SuperwhisperAckDeliveryRequest,
  type SuperwhisperAckDeliveryResult,
  type SuperwhisperArmRequest,
  type SuperwhisperArmStatus,
  type SuperwhisperCancelRequest,
  type SuperwhisperCancelResult,
  type SuperwhisperCapturePhase,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperFailureCode,
  type SuperwhisperForgetLossesRequest,
  type SuperwhisperLoss,
  type SuperwhisperModeProfile,
  type SuperwhisperRecordingCheck,
  type SuperwhisperRootResolution,
  type SuperwhisperSetRootOverrideRequest,
  type SuperwhisperSettleInterruptedRequest,
  type SuperwhisperStatus,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import {
  DesktopJarvisStatusService,
  type JarvisAutoRetranscribe,
} from "../jarvis/DesktopJarvisStatusService.ts";
import { loadConsumedLedger } from "./consumedLedger.ts";
import { loadLossJournal, type CaptureEvidence } from "./lossJournal.ts";
import {
  assessRecording,
  readPathStats,
  readRecordingFiles,
  sameFile,
  sameStatTuple,
  statTuple,
  trimmedString,
  type StatTuple,
} from "./metaParser.ts";
import {
  delaysImportUntilMs,
  EMPTY_FOLDER_MS,
  isActive,
  newestRecording,
  quietLimitMs,
  recordingPhase,
  type RecordingActivity,
} from "./recordingActivity.ts";
import { recordingTimeline } from "./recordingTimeline.ts";
import {
  findRetry,
  isCopyOfFinished,
  isImportedRecording,
  LONG_RECORDING_MS,
  sleptBetween,
  type RetryCandidate,
  type RetrySource,
  type Sleep,
} from "./retranscription.ts";
import {
  defaultRecordingsDirs,
  findCurrentRecordingsDir,
  isMacosAccessMissing,
  readSuperwhisperAppFolderDirectory,
  readSuperwhisperModeHintsWithStats,
  resolveSuperwhisperRoot,
  type AppFolderDirectoryReader,
} from "./rootResolver.ts";

export class DesktopSuperwhisperService extends Context.Service<
  DesktopSuperwhisperService,
  {
    readonly getStatus: Effect.Effect<SuperwhisperStatus>;
    readonly arm: (input: SuperwhisperArmRequest) => Effect.Effect<SuperwhisperArmStatus>;
    readonly cancel: (input: SuperwhisperCancelRequest) => Effect.Effect<SuperwhisperCancelResult>;
    readonly listActiveArms: Effect.Effect<ReadonlyArray<SuperwhisperArmStatus>>;
    readonly listPendingDeliveries: Effect.Effect<ReadonlyArray<SuperwhisperDeliveryPayload>>;
    readonly acknowledgeDelivery: (
      input: SuperwhisperAckDeliveryRequest,
    ) => Effect.Effect<SuperwhisperAckDeliveryResult>;
    readonly setRootOverride: (
      input: SuperwhisperSetRootOverrideRequest,
    ) => Effect.Effect<SuperwhisperRootResolution, DesktopAppSettings.DesktopSettingsWriteError>;
    /** Reads the recordings folder once; it starts no capture and no watcher. */
    readonly detectRecording: Effect.Effect<SuperwhisperRecordingCheck>;
    /** Lost captures that the server owning their thread does not have yet. */
    readonly listLosses: Effect.Effect<ReadonlyArray<SuperwhisperLoss>>;
    readonly forgetLosses: (input: SuperwhisperForgetLossesRequest) => Effect.Effect<void>;
    readonly settleInterrupted: (
      input: SuperwhisperSettleInterruptedRequest,
    ) => Effect.Effect<void>;
    readonly scanNow: Effect.Effect<void>;
  }
>()("@t3tools/desktop/jones/superwhisper/DesktopSuperwhisperService") {}

interface ServiceOptions {
  readonly platform: string;
  readonly homeDir: string;
  readonly readAppFolderDirectory?: AppFolderDirectoryReader;
  readonly stateFilePath?: string;
  readonly lossFilePath?: string;
  readonly appVersion?: string;
  readonly nowMonotonicMs?: () => number;
  readonly nowWallIso?: () => string;
  readonly nowFsMs?: () => number;
  readonly pollIntervalMs?: number;
  readonly stabilityMs?: number;
  readonly armStartTimeoutMs?: number;
  readonly lookbackMs?: number;
  readonly autoRetranscribe?: Effect.Effect<JarvisAutoRetranscribe>;
  readonly retryStartGraceMs?: number;
  readonly retryOffConfirmMs?: number;
  readonly retryTotalTimeoutMs?: number;
  readonly watcherFactory?: (dir: string, onChange: () => void) => { close(): void };
}

interface RecordingRoot {
  readonly dir: string;
  readonly stats: NodeFS.Stats;
}
interface DetectedRecording {
  readonly root: RecordingRoot;
  readonly folderId: string;
  readonly folderStats: NodeFS.Stats;
  readonly audioMs: number | null;
}
interface RecordingFolder {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly files: Awaited<ReturnType<typeof readRecordingFiles>>;
  /** Folder stat tuple when before/after lstat stayed unchanged during observation. */
  readonly folderStat: StatTuple | null;
  /** Whether every cached stat tuple passed the racy-clock cleanliness margin when observed. */
  readonly statsSettledAtRead: boolean;
}
interface VerifiedBoundSnapshot {
  readonly folderStat: StatTuple;
  readonly metaStat: StatTuple | "missing";
  readonly wavStat: StatTuple | "missing";
  readonly files: RecordingFolder["files"];
}
interface Binding {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly boundAtMs: number;
  /** When the previous scan read it. */
  lastReadAtMs: number;
  /** The audio it had when it was bound. */
  readonly boundAudioMs: number;
  audioMs: number | null;
  hasObservedRecordingFiles: boolean;
  /** By the wall clock. No import can have begun after it. */
  firstAudioAtMs: number | null;
  lastProgressAtMs: number;
  lastMetaSha256: string | null;
  lastWavFingerprint: string;
  stability: { readonly fingerprint: string; readonly sinceMs: number } | null;
  /** Last stat-verified file snapshot so unchanged 4 Hz polls skip re-reading/hashing. */
  lastSnapshot: VerifiedBoundSnapshot | null;
}
interface RecentFolder extends RecordingActivity, RetryCandidate {
  readonly folder: RecordingFolder;
  /** Jarvis imports nothing before this time because of this recording. */
  readonly delaysImportUntilMs: number;
}
interface ModeHintsSnapshot {
  readonly hints: ReadonlyMap<string, boolean>;
  readonly version: number;
}
interface CachedModeHints {
  readonly dirStat: StatTuple;
  readonly files: ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }>;
  readonly snapshot: ModeHintsSnapshot;
}
interface CachedFinishedFolder {
  readonly folderStat: StatTuple;
  readonly metaStat: StatTuple;
  readonly wavStat: StatTuple | "missing";
  readonly folder: RecordingFolder;
  readonly modeProfile: SuperwhisperModeProfile;
  readonly modeHintsVersion: number | null;
  readonly recentFolder: RecentFolder;
}
interface FinishedRecording {
  readonly metaSha256: string;
  readonly payload: Omit<SuperwhisperDeliveryPayload, "armId" | "deliveryId" | "target">;
}
/** When the words were spoken. An import's own files only say when it was imported. */
interface SpokenClock {
  readonly folderBirthtimeMs: number;
  readonly wavMtimeMs: number | null;
}
/** A finished long recording whose second transcription may still come. */
interface RetryWait {
  readonly first: FinishedRecording;
  readonly source: RetrySource;
  readonly spoken: SpokenClock;
  readonly sinceMs: number;
  /** Null until Jarvis was going to make one. */
  lastExpectedAtMs: number | null;
  idleSinceMs: number | null;
  retry: Binding | null;
}
interface SetupEvidence {
  recording: Parameters<typeof recordingEvidence>[0];
  /** The recordings folders it looked for. */
  directories: ReadonlyArray<string>;
}
type UsedRecording = Pick<Binding, "id" | "stats"> & { readonly lastMetaSha256: string | null };
/** Why a capture ended, for the log. */
type Ending =
  | "delivered"
  | "delivered_first_transcript"
  | "cancelled"
  | "expired_no_recording"
  | "expired_no_audio"
  | "expired_stalled"
  | "held_ambiguous_import"
  | "held_no_audio"
  | "held_recording_lost"
  | "held_taken"
  | "held_unverified"
  | "root_unavailable"
  | "setup_timed_out"
  | "app_quit";
interface Arm {
  status: SuperwhisperArmStatus;
  /** Where it looks. This can change until it has a recording. */
  root: RecordingRoot;
  /** Whether that folder could not be listed the last time. */
  rootLost: boolean;
  /** An Enter capture for a specific recording must end if it loses that recording. */
  readonly exactRecording: boolean;
  modeHints: ReadonlyMap<string, boolean>;
  modeHintsVersion: number;
  /** When the start timeout began. Null while another capture keeps Superwhisper busy. */
  startClockMs: number | null;
  /** Its last recording failed at once, so the owner starts another right away or not at all. */
  failed: boolean;
  /**
   * Folders that were there when it was armed, or that belong to nobody. It takes only recordings
   * made since, or one whose WAV or files no longer match the fingerprint here.
   */
  passed: Map<string, string | null>;
  /** Folders that were there when it was armed. Any other was made since, or moved in. */
  knownIds: ReadonlySet<string>;
  /** When it was armed, or earlier if the wall clock was set back since. */
  armedAtMs: number;
  readonly armedAwakeMs: number;
  /** The recording it is for if the empty folder that was the newest one turns out an import. */
  beforeImport: { readonly importId: string; readonly id: string } | null;
  /** The paused recording it waits for, unless a new one starts first. */
  paused: RecordingFolder | null;
  binding: Binding | null;
  retryWait: RetryWait | null;
  /** What its pending delivery came from. It only counts as used once the app confirms it. */
  handedOver: ReadonlyArray<UsedRecording>;
  /** What to tell the owner once its transcript is sent. */
  notice: string | null;
}

const { logInfo, logWarning } = makeComponentLogger("desktop-superwhisper");

const ROOT_UNAVAILABLE = "The Superwhisper recordings folder became unavailable.";
const DETECTED_RECORDING_UNVERIFIED =
  "The Superwhisper recording detected by Enter disappeared, changed, or could not be verified.";
const DETECTED_RECORDING_TAKEN =
  "The Superwhisper recording detected by Enter was already taken by another capture.";
const SETUP_TIMED_OUT = "Superwhisper setup timed out. Check the recordings folder and try again.";
const UNCLEAR_AFTER_SLEEP =
  "The computer slept while this recording arrived, so it could belong to another thread and was not sent. Its words are in Superwhisper's History.";
const SETUP_ENDINGS: Readonly<Record<string, readonly [Ending, SuperwhisperFailureCode]>> = {
  [DETECTED_RECORDING_UNVERIFIED]: ["held_unverified", "recording_unverified"],
  [DETECTED_RECORDING_TAKEN]: ["held_taken", "recording_taken"],
  [SETUP_TIMED_OUT]: ["setup_timed_out", "setup_timed_out"],
  [UNCLEAR_AFTER_SLEEP]: ["held_ambiguous_import", "recording_unclear_after_sleep"],
};
const FOLDER_CLOCK_SKEW_MS = 300_000;
/** As long as the Error Desk waits for other failures. Attaching a recording again later still helps. */
const LOSS_WAIT_MS = 600_000;
const RACY_STAT_MARGIN_MS = 2_000;
const MAX_FINISHED_FOLDER_CACHE_ENTRIES = 256;
const MAX_MODE_HINTS_CACHE_ENTRIES = 16;
const MAX_DETECTED_RECORDINGS = 64;
const EMPTY_MODE_HINTS: ModeHintsSnapshot = { hints: new Map(), version: 0 };
// Scans run four times a second, so a longer gap means the computer slept or the app was stopped.
const MAX_SCAN_GAP_MS = 5_000;
// An import is only mistaken for a live recording after a sleep of most of its length, and Jarvis's
// are longer than 270 s. Shorter gaps can be this app stalling while the owner speaks.
const MIN_SLEEP_MS = 60_000;
const MAX_SLEEPS = 32;
// How often a waiting capture checks that Superwhisper still records where it looks.
const FOLLOW_ROOT_MS = 5_000;
const FOLLOW_LOST_ROOT_MS = 1_000;
const READ_ATTEMPTS = 3;
// The empty folder that Superwhisper can leave behind comes 1 to 5 s before the real one. One that is
// empty for longer was a recording, cancelled before its first files.
const STRAY_FOLDER_MS = 6_000;
// No import measured left its folder empty for longer than 1.1 s, so after this it is a recording's.
const EMPTY_IMPORT_MS = 3_000;
// Superwhisper finishes a recording that failed at once without any audio.
const NO_AUDIO_MS = 100;
const FAILED_RESTART_MS = 30_000;
// Some disks only store even seconds, so a file can seem a little older than it is.
const FILE_TIME_MARGIN_MS = 2_000;
// The press and the end of the transcription can cross, so a recording that finished this shortly
// before is still meant. Kept small: one that finished earlier was dictated into another app.
const JUST_FINISHED_MS = 2_000;
const RECORDING_FAILED =
  "The last recording failed, but this thread is still waiting. Start another within 30 seconds.";
const BELONGS_ELSEWHERE =
  "If you only paused the last recording, it belongs to another thread, and this one waits for the next. To move it here, attach it there, cancel it there and here, then attach it here again.";
const NO_FULL_TRANSCRIPT =
  "Only the first transcript was used: the full one from Jarvis never arrived.";
const UNCLEAR_FULL_TRANSCRIPT =
  "Only the first transcript was used: the full one could belong to another recording of the same size.";

function folderTimestampMs(id: string): number | null {
  if (/^\d{10}$/.test(id)) return Number(id) * 1_000;
  if (/^\d{13}$/.test(id)) return Number(id);
  return null;
}

function isArchivedFolder(id: string, cutoffMs: number): boolean {
  const timestamp = folderTimestampMs(id);
  return timestamp !== null && timestamp < cutoffMs - FOLDER_CLOCK_SKEW_MS;
}

/** Whole milliseconds, because `sameFile` explains why the birth time is not exact. */
function folderKey(stats: NodeFS.Stats): string {
  return `${stats.dev}:${stats.ino}:${Math.round(stats.birthtimeMs)}`;
}

function wavFingerprint(wavStats: RecordingFolder["files"]["wavStats"]): string {
  return `${wavStats?.size ?? -1}|${wavStats?.mtimeMs ?? -1}|${wavStats?.ino ?? -1}`;
}

function filesFingerprint({ wavStats, metaSha256 }: RecordingFolder["files"]): string {
  return `${wavFingerprint(wavStats)}|${metaSha256}`;
}

function oldestFirst(left: RecordingFolder, right: RecordingFolder) {
  return left.stats.birthtimeMs - right.stats.birthtimeMs || left.id.localeCompare(right.id);
}

async function readDirectory(root: RecordingRoot) {
  const current = await readPathStats(root.dir);
  if (current.kind !== "ready") return current.kind === "invalid" ? "transient" : current.kind;
  return current.stats.isDirectory() && sameFile(root.stats, current.stats) ? "ready" : "invalid";
}

async function listFolders(root: RecordingRoot): Promise<string[] | null> {
  if ((await readDirectory(root)) !== "ready") return null;
  try {
    const entries = await NodeFSP.readdir(root.dir, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          entry.name.trim() === entry.name &&
          entry.name.length > 0 &&
          entry.name.length <= 256,
      )
      .map((entry) => entry.name);
  } catch {
    return null;
  }
}

async function isEmptyDirectory(directory: string): Promise<boolean> {
  try {
    const entries = await NodeFSP.opendir(directory, { bufferSize: 1 });
    try {
      return (await entries.read()) === null;
    } finally {
      await entries.close();
    }
  } catch {
    return false;
  }
}

class BoundedLruCache<K, V> {
  private readonly entries = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: K): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

async function matchesCachedFileStat(
  filePath: string,
  expected: StatTuple | "missing",
): Promise<boolean> {
  const current = await readPathStats(filePath);
  if (expected === "missing") return current.kind === "missing";
  return (
    current.kind === "ready" && current.stats.isFile() && sameStatTuple(expected, current.stats)
  );
}

async function snapshotModeFiles(
  directory: string,
): Promise<ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }> | null> {
  let names: string[];
  try {
    names = (await NodeFSP.readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return null;
  }
  const results = await Promise.all(
    names.map(async (name) => {
      const fileStats = await readPathStats(NodePath.join(directory, name));
      if (fileStats.kind !== "ready" || !fileStats.stats.isFile()) return null;
      return { name, stat: statTuple(fileStats.stats) };
    }),
  );
  if (results.some((entry) => entry === null)) return null;
  return results as ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }>;
}

function sameModeFiles(
  left: ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }>,
  right: ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.name !== b.name || !sameStatTuple(a.stat, b.stat)) return false;
  }
  return true;
}

function buildRecentFolder(
  folder: RecordingFolder,
  options: Parameters<typeof assessRecording>[1],
): RecentFolder | null {
  const { id, files, stats } = folder;
  const result = assessRecording(files, options);
  const phase = recordingPhase(result);
  if (phase === null) return null;
  const createdAtMs = stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs;
  const importHeldUntilMs = delaysImportUntilMs(result, stats.mtimeMs);
  return {
    id,
    folder,
    phase,
    createdAtMs,
    lastWriteAtMs: Math.max(createdAtMs, files.wavStats?.mtimeMs ?? 0, files.metaMtimeMs ?? 0),
    imported: isImportedRecording(folder),
    audioMs: files.audioMs,
    audioBytes: files.wavStats?.size ?? null,
    finishedAtMs: phase === "finished" || importHeldUntilMs === 0 ? files.metaMtimeMs : null,
    delaysImportUntilMs: importHeldUntilMs,
  };
}

function isStatSettled(stat: StatTuple | "missing", nowMs: number): boolean {
  if (stat === "missing") return true;
  if (!Number.isFinite(nowMs) || !Number.isFinite(stat.mtimeMs) || !Number.isFinite(stat.ctimeMs)) {
    return false;
  }
  const latestMs = Math.max(stat.mtimeMs, stat.ctimeMs);
  return latestMs <= nowMs && latestMs < nowMs - RACY_STAT_MARGIN_MS;
}

function areFolderStatsSettled(
  folderStat: StatTuple,
  metaStat: StatTuple | "missing",
  wavStat: StatTuple | "missing",
  nowMs: number,
): boolean {
  return (
    isStatSettled(folderStat, nowMs) &&
    isStatSettled(metaStat, nowMs) &&
    isStatSettled(wavStat, nowMs)
  );
}

function areModeStatsSettled(
  dirStat: StatTuple,
  files: ReadonlyArray<{ readonly name: string; readonly stat: StatTuple }>,
  nowMs: number,
): boolean {
  return isStatSettled(dirStat, nowMs) && files.every((entry) => isStatSettled(entry.stat, nowMs));
}

function toVerifiedBoundSnapshot(folder: RecordingFolder): VerifiedBoundSnapshot | null {
  const { files, folderStat, statsSettledAtRead } = folder;
  if (
    folderStat === null ||
    !statsSettledAtRead ||
    files.bothMissing ||
    files.hasInvalidRecordingFile ||
    !files.hasRecordingFiles ||
    files.kind === "transient" ||
    files.kind === "invalid"
  ) {
    return null;
  }
  const metaStat = files.kind === "ready" ? files.metaStat : "missing";
  if (metaStat === null || files.wavStat === null) return null;
  return { folderStat, metaStat, wavStat: files.wavStat, files };
}

type FolderObservation =
  | { readonly kind: "ready"; readonly folder: RecordingFolder }
  | { readonly kind: "missing" | "invalid" | "transient" | "old" | "older" | "root-invalid" };

async function observeFolder(
  root: RecordingRoot,
  id: string,
  nowFsMs: () => number,
  options?: {
    readonly boundTo?: NodeFS.Stats;
    readonly newFolder?: boolean;
    readonly provisional?: boolean;
    readonly cutoffMs?: number;
    readonly minCreatedAtMs?: number;
  },
): Promise<FolderObservation> {
  const readStartedFsMs = nowFsMs();
  const rootState = await readDirectory(root);
  if (rootState !== "ready") {
    return {
      kind: rootState === "invalid" || rootState === "missing" ? "root-invalid" : rootState,
    };
  }
  const directory = NodePath.join(root.dir, id);
  const before = await readPathStats(directory);
  if (before.kind !== "ready")
    return { kind: before.kind === "invalid" ? "transient" : before.kind };
  if (
    !before.stats.isDirectory() ||
    (options?.boundTo && !sameFile(before.stats, options.boundTo))
  ) {
    return { kind: "invalid" };
  }
  const { birthtimeMs, mtimeMs } = before.stats;
  if (options?.cutoffMs !== undefined && Math.max(birthtimeMs, mtimeMs) < options.cutoffMs) {
    return { kind: "old" };
  }
  const createdAtMs = birthtimeMs > 0 ? birthtimeMs : mtimeMs;
  if (options?.minCreatedAtMs !== undefined && createdAtMs < options.minCreatedAtMs) {
    return { kind: "older" };
  }
  const files = await readRecordingFiles(directory);
  if (
    (options?.newFolder || options?.provisional) &&
    files.bothMissing &&
    !(await isEmptyDirectory(directory))
  ) {
    // Re-check in case output.wav or meta.json arrived between reading files and checking emptiness.
    const recheck = await readRecordingFiles(directory);
    return { kind: recheck.bothMissing ? "invalid" : "transient" };
  }
  const after = await readPathStats(directory);
  if (after.kind !== "ready") return { kind: after.kind === "invalid" ? "transient" : after.kind };
  if (!sameFile(before.stats, after.stats)) return { kind: "invalid" };
  const finalRootState = await readDirectory(root);
  if (finalRootState !== "ready") {
    return {
      kind:
        finalRootState === "invalid" || finalRootState === "missing"
          ? "root-invalid"
          : finalRootState,
    };
  }
  const readFinishedFsMs = nowFsMs();
  const beforeTuple = statTuple(before.stats);
  const folderStat = sameStatTuple(beforeTuple, after.stats) ? beforeTuple : null;
  const statsSettledAtRead =
    folderStat !== null &&
    files.metaStat !== null &&
    files.wavStat !== null &&
    areFolderStatsSettled(folderStat, files.metaStat, files.wavStat, readStartedFsMs) &&
    areFolderStatsSettled(folderStat, files.metaStat, files.wavStat, readFinishedFsMs);
  return {
    kind: "ready",
    folder: { id, stats: before.stats, files, folderStat, statsSettledAtRead },
  };
}

async function observeBoundFolder(
  root: RecordingRoot,
  binding: Binding,
  provisional: boolean,
  nowFsMs: () => number,
): Promise<FolderObservation> {
  const snapshot = binding.lastSnapshot;
  if (snapshot !== null && !provisional && binding.stability === null) {
    const lookupBeforeFsMs = nowFsMs();
    if (
      areFolderStatsSettled(
        snapshot.folderStat,
        snapshot.metaStat,
        snapshot.wavStat,
        lookupBeforeFsMs,
      )
    ) {
      const rootState = await readDirectory(root);
      if (rootState !== "ready") {
        binding.lastSnapshot = null;
        return {
          kind: rootState === "invalid" || rootState === "missing" ? "root-invalid" : rootState,
        };
      }
      const directory = NodePath.join(root.dir, binding.id);
      const before = await readPathStats(directory);
      if (before.kind !== "ready") {
        binding.lastSnapshot = null;
        return { kind: before.kind === "invalid" ? "transient" : before.kind };
      }
      if (!before.stats.isDirectory() || !sameFile(before.stats, binding.stats)) {
        binding.lastSnapshot = null;
        return { kind: "invalid" };
      }
      if (sameStatTuple(snapshot.folderStat, before.stats)) {
        const [metaOk, wavOk] = await Promise.all([
          matchesCachedFileStat(NodePath.join(directory, "meta.json"), snapshot.metaStat),
          matchesCachedFileStat(NodePath.join(directory, "output.wav"), snapshot.wavStat),
        ]);
        if (metaOk && wavOk) {
          const after = await readPathStats(directory);
          const finalRootState = await readDirectory(root);
          const lookupAfterFsMs = nowFsMs();
          if (
            after.kind === "ready" &&
            after.stats.isDirectory() &&
            sameStatTuple(snapshot.folderStat, after.stats) &&
            finalRootState === "ready" &&
            areFolderStatsSettled(
              snapshot.folderStat,
              snapshot.metaStat,
              snapshot.wavStat,
              lookupAfterFsMs,
            )
          ) {
            return {
              kind: "ready",
              folder: {
                id: binding.id,
                stats: before.stats,
                files: snapshot.files,
                folderStat: snapshot.folderStat,
                statsSettledAtRead: true,
              },
            };
          }
        }
      }
    }
    binding.lastSnapshot = null;
  }

  const observed = await observeFolder(root, binding.id, nowFsMs, {
    boundTo: binding.stats,
    provisional,
  });
  binding.lastSnapshot =
    observed.kind === "ready" && binding.stability === null
      ? toVerifiedBoundSnapshot(observed.folder)
      : null;
  return observed;
}

function newBinding(folder: RecordingFolder, now: number, wallNow: number): Binding {
  const { id, stats, files } = folder;
  return {
    id,
    stats,
    boundAtMs: now,
    lastReadAtMs: now,
    boundAudioMs: files.audioMs ?? 0,
    audioMs: files.audioMs,
    hasObservedRecordingFiles: false,
    firstAudioAtMs: files.wavStats === null ? null : wallNow,
    lastProgressAtMs: now,
    lastMetaSha256: null,
    lastWavFingerprint: wavFingerprint(null),
    stability: null,
    lastSnapshot: toVerifiedBoundSnapshot(folder),
  };
}

function trackProgress(binding: Binding, files: RecordingFolder["files"], now: number) {
  binding.lastReadAtMs = now;
  binding.audioMs = files.audioMs ?? binding.audioMs;
  const wave = wavFingerprint(files.wavStats);
  if (files.wavObserved && wave !== binding.lastWavFingerprint) {
    binding.lastProgressAtMs = now;
    binding.lastWavFingerprint = wave;
  }
  if (files.metaObserved && files.metaSha256 !== binding.lastMetaSha256) {
    binding.lastProgressAtMs = now;
    binding.lastMetaSha256 = files.metaSha256;
  }
}

/** The transcript with the details to deliver, or null until Superwhisper has finished it. */
function finishedRecording(
  folderId: string,
  result: ReturnType<typeof assessRecording>,
  spoken: SpokenClock,
): FinishedRecording | null {
  if (result.kind !== "ready" || result.completion === null || result.metaSha256 === null) {
    return null;
  }
  const { modeName, languageModelName, duration, segments } = result.metadata;
  return {
    metaSha256: result.metaSha256,
    payload: {
      folderId,
      ...result.completion,
      modeName,
      languageModelName,
      durationMs: duration !== null && duration >= 0 ? Math.round(duration) : null,
      timeline: recordingTimeline({ segments, durationMs: duration, ...spoken }),
      recordingEndedAtMs: spoken.wavMtimeMs,
    },
  };
}

function startWatcher(dir: string, onChange: () => void) {
  const watcher = NodeFS.watch(dir, { persistent: false }, onChange);
  watcher.on("error", () => watcher.close());
  return watcher;
}

/** The recording a capture ended with, and whether it had any audio. */
function recordingEvidence(
  recording: { readonly stats: NodeFS.Stats; readonly audioMs: number | null } | null,
): Pick<CaptureEvidence, "hadAudio" | "recording"> {
  if (recording === null) return { hadAudio: false, recording: null };
  const key = NodeCrypto.createHash("sha256").update(folderKey(recording.stats)).digest("hex");
  return { hadAudio: (recording.audioMs ?? 0) >= NO_AUDIO_MS, recording: key.slice(0, 24) };
}

function capturePhase({ status, retryWait }: Arm): SuperwhisperCapturePhase {
  if (status.state === "delivering") return "delivering";
  if (retryWait !== null || status.state === "stabilizing") return "transcribing";
  return status.state === "bound" ? "recording" : "waiting";
}

function captureEvidence(arm: Arm): CaptureEvidence {
  const { armId, target, deliveryId } = arm.status;
  return {
    captureId: armId,
    target,
    phase: capturePhase(arm),
    deliveryId,
    ...recordingEvidence(arm.binding),
  };
}

function canScan(arm: Arm): boolean {
  return arm.status.state !== "delivering";
}

function waitingForRecording(arm: Arm): boolean {
  return !arm.binding?.hasObservedRecordingFiles;
}

/** Whether it can still look elsewhere, because no recording is its own yet. */
function canFollowRoot(arm: Arm): boolean {
  return canScan(arm) && arm.binding === null && !arm.exactRecording;
}

function sameRoot(left: Arm["root"], right: Arm["root"]): boolean {
  return sameFile(left.stats, right.stats);
}

export const makeDesktopSuperwhisperService = Effect.fn("DesktopSuperwhisperService.make")(
  function* ({
    platform,
    homeDir,
    readAppFolderDirectory,
    stateFilePath,
    lossFilePath,
    appVersion,
    nowMonotonicMs = () => performance.now(),
    nowWallIso = () => DateTime.formatIso(DateTime.nowUnsafe()),
    nowFsMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe()),
    pollIntervalMs = 250,
    stabilityMs = 500,
    armStartTimeoutMs = 120_000,
    // Jarvis can import a recording until 2 h after it started, and a little later in practice.
    lookbackMs = 10_800_000,
    autoRetranscribe = Effect.succeed("off"),
    // The slowest import measured started within 50 s; counted only while Superwhisper is idle.
    retryStartGraceMs = 90_000,
    // One missed Jarvis status must not end the wait.
    retryOffConfirmMs = 2_000,
    // Jarvis imports nothing while the next recording runs, however long that is, and can wait 2 h.
    // That is too long to hold back a message that is ready, so its first transcript goes instead.
    retryTotalTimeoutMs = 1_200_000,
    watcherFactory = startWatcher,
  }: ServiceOptions) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const window = yield* DesktopWindow.DesktopWindow;
    const consumedLedger = yield* Effect.promise(() => loadConsumedLedger(stateFilePath));
    const losses = yield* Effect.promise(() =>
      loadLossJournal({
        stateFilePath: lossFilePath,
        appVersion,
        nowMs: () => Date.parse(nowWallIso()),
        holdMs: LOSS_WAIT_MS,
      }),
    );
    const mutex = yield* Semaphore.make(1);
    const scanRequests = yield* Queue.sliding<void>(1);
    const activeArms = new Map<string, Arm>();
    const claimedFolders = new Map<string, Binding>();
    const pendingDeliveries = new Map<string, SuperwhisperDeliveryPayload>();
    const deliveredKeys = new Set<string>();
    const watchers = new Map<string, { close(): void } | null>();
    const finishedFolderCache = new BoundedLruCache<string, CachedFinishedFolder>(
      MAX_FINISHED_FOLDER_CACHE_ENTRIES,
    );
    const modeHintsCache = new BoundedLruCache<string, CachedModeHints>(
      MAX_MODE_HINTS_CACHE_ENTRIES,
    );
    const detectedRecordings = new BoundedLruCache<string, DetectedRecording>(
      MAX_DETECTED_RECORDINGS,
    );
    let modeHintsVersion = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let awakeMs = 0;
    let lastReadMs = nowMonotonicMs();
    let lastFollowMs = 0;
    const sleeps: Sleep[] = [];
    /** Null while nothing is captured, because then nothing is observed either. */
    let lastObservedMs: number | null = null;

    /** Time spent watching recordings. Every limit counts this, so sleep never uses one up. */
    const nowAwakeMs = () => {
      const readMs = nowMonotonicMs();
      awakeMs += Math.min(Math.max(0, readMs - lastReadMs), MAX_SCAN_GAP_MS);
      lastReadMs = readMs;
      return awakeMs;
    };

    const nowWallMs = () => Date.parse(nowWallIso());

    /** Runs apart from the scans, which can wait for a slow disk while the computer is awake. */
    const noteSleep = () => {
      if (lastObservedMs === null) return;
      const now = nowWallMs();
      // Set back, the clock repeats times that were noted as slept.
      if (now < lastObservedMs - MAX_SCAN_GAP_MS) sleeps.length = 0;
      else if (now - lastObservedMs >= MIN_SLEEP_MS) {
        sleeps.push({ fromMs: lastObservedMs, toMs: now });
        if (sleeps.length > MAX_SLEEPS) sleeps.shift();
      }
      lastObservedMs = now;
    };

    /**
     * Whether a recording only looks live because the computer slept after its folder was made. An
     * app that was stopped looks the same, so this alone does not prove an import.
     */
    function isUnclearAfterSleep(
      folder: RecordingFolder,
      liveMs = 0,
      firstAudioAtMs: number | null = null,
    ): boolean {
      const { stats, files } = folder;
      if (files.wavStats === null) return false;
      const untilMs = Math.min(files.wavStats.mtimeMs, firstAudioAtMs ?? Infinity);
      const sleptMs = sleptBetween(sleeps, stats.birthtimeMs, untilMs);
      return sleptMs > 0 && isImportedRecording(folder, liveMs, sleptMs);
    }

    const requestScan = () => {
      Queue.offerUnsafe(scanRequests, undefined);
    };
    const dispatch = window.dispatchSuperwhisperEvent;

    const syncWatchers = () => {
      const desired = new Set([...activeArms.values()].filter(canScan).map((arm) => arm.root.dir));
      lastObservedMs = desired.size === 0 ? null : (lastObservedMs ?? nowWallMs());
      for (const [dir, watcher] of watchers) {
        if (desired.has(dir)) continue;
        watcher?.close();
        watchers.delete(dir);
      }
      for (const dir of desired) {
        if (watchers.has(dir)) continue;
        try {
          watchers.set(dir, watcherFactory(dir, requestScan));
        } catch {
          // Polling continues when kqueue cannot watch this directory.
          watchers.set(dir, null);
        }
      }
      if (desired.size > 0 && timer === undefined && pollIntervalMs > 0) {
        // oxlint-disable-next-line effecttsgo/global-timers -- The native watcher fallback must not keep Electron alive.
        timer = setInterval(() => {
          noteSleep();
          requestScan();
        }, pollIntervalMs);
        timer.unref();
      } else if (desired.size === 0 && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    function excludeFolderFromWaitingArms(source: Arm, folderId: string) {
      for (const waiting of activeArms.values()) {
        if (waitingForRecording(waiting) && sameRoot(waiting.root, source.root)) {
          // A waiting arm must not take this recording after its claim is released.
          waiting.passed.set(folderId, null);
        }
      }
    }

    function recordConsumedBinding(
      arm: Arm,
      { id, stats, lastMetaSha256 }: UsedRecording,
      outcome: "delivered" | "cancelled" | "held" | "expired",
    ) {
      consumedLedger.record({
        rootDir: arm.root.dir,
        folderId: id,
        folderKey: folderKey(stats),
        metaSha256: lastMetaSha256,
        consumedAt: nowWallIso(),
        outcome,
        targetKey: getSuperwhisperTargetKey(arm.status.target),
      });
    }

    const used = ({ id, stats, files }: RecordingFolder): UsedRecording => {
      return { id, stats, lastMetaSha256: files.metaSha256 };
    };

    const save = (flush: () => Promise<string | null>, problem: string) =>
      Effect.promise(flush).pipe(
        Effect.flatMap((code) => (code === null ? Effect.void : logWarning(problem, { code }))),
      );
    const saveLosses = save(losses.flush, "could not save the lost captures");
    const saveConsumed = save(consumedLedger.flush, "could not save the used recordings").pipe(
      Effect.andThen(saveLosses),
    );

    /** Says why a capture ended, without its words, its title or its folder. */
    const logEnding = Effect.fnUntraced(function* (
      { armId, target, state }: SuperwhisperArmStatus,
      ending: Ending,
      sinceAwakeMs: number,
      failureCode: SuperwhisperFailureCode | null,
      hadAudio: boolean,
    ) {
      const isLoss =
        failureCode !== null && superwhisperLossVerdict(failureCode, hadAudio) !== null;
      const why = failureCode === null ? { ending } : { ending, failureCode, hadAudio };
      yield* Effect.annotateCurrentSpan(why);
      yield* (isLoss ? logWarning : logInfo)("recording capture ended", {
        ...why,
        stage: state,
        armId,
        targetKind: target.kind,
        awakeMs: Math.round(nowAwakeMs() - sinceAwakeMs),
      });
    });

    /** `macos_access_missing` if that is why a folder could not be read, and otherwise `code`. */
    const unlessNoAccess = (directories: ReadonlyArray<string>, code: SuperwhisperFailureCode) =>
      Effect.promise(() => isMacosAccessMissing(directories)).pipe(
        Effect.timeoutOrElse({ duration: 1_000, orElse: () => Effect.succeed(false) }),
        Effect.map((isMissing) => (isMissing ? "macos_access_missing" : code)),
      );

    /** Whether its words wait for the app to confirm them. */
    function isHandedOver(key: string): boolean {
      return [...activeArms.values()].some(({ handedOver }) =>
        handedOver.some(({ stats }) => folderKey(stats) === key),
      );
    }

    /**
     * Whether no new capture can take this recording. One whose capture was cancelled or expired can
     * be taken again until its words are known: the owner may still be speaking them. After it
     * expired in a pause, only the same thread can: a cancelled recording can be moved, but this one
     * already has words for that thread.
     */
    function isUsedUp(
      { dir }: RecordingRoot,
      { id, stats, files }: RecordingFolder,
      target?: SuperwhisperTarget,
    ) {
      const key = folderKey(stats);
      if (isHandedOver(key) || consumedLedger.isSent(dir, id, key)) return true;
      if (target && consumedLedger.isExpiredForOther(dir, id, key, target)) return true;
      const hasWords = files.kind === "ready" && files.metadata.rawResult !== null;
      return hasWords && consumedLedger.isConsumed(dir, id, key);
    }

    /** Whether an earlier capture has this recording, or gets it before a new one can. */
    function isTaken(root: RecordingRoot, { id, stats }: RecordingFolder): boolean {
      return (
        claimedFolders.has(folderKey(stats)) ||
        [...activeArms.values()].some(
          (arm) =>
            waitingForRecording(arm) && sameRoot(arm.root, root) && arm.passed.get(id) !== null,
        )
      );
    }

    /** Whether `arm` cannot get a recording yet: an earlier capture is unfinished, or any has one. */
    function mustWait(arm: Arm): boolean {
      let isEarlier = true;
      for (const other of activeArms.values()) {
        if (other === arm) isEarlier = false;
        else if (canScan(other) && sameRoot(other.root, arm.root)) {
          if (isEarlier || !waitingForRecording(other)) return true;
        }
      }
      return false;
    }

    function startExpired(arm: Arm): boolean {
      if (!waitingForRecording(arm)) return false;
      if (mustWait(arm)) {
        arm.startClockMs = null;
        return false;
      }
      arm.startClockMs ??= nowAwakeMs();
      // One that has begun gets the full time to write its first files.
      const limitMs = arm.failed && arm.binding === null ? FAILED_RESTART_MS : armStartTimeoutMs;
      return nowAwakeMs() - arm.startClockMs >= limitMs;
    }

    const finish = Effect.fn("desktop.superwhisper.finish")(function* (
      arm: Arm,
      state: "held" | "expired" | "cancelled" | "delivered",
      ending: Ending,
      /** Why its words did not arrive, or null when they did. */
      failureCode: SuperwhisperFailureCode | null,
      reason: string | null = null,
      evidence: CaptureEvidence = captureEvidence(arm),
    ) {
      const before = arm.status;
      const { armId, boundFolderId, deliveryId } = before;
      activeArms.delete(armId);
      pendingDeliveries.delete(armId);
      if (arm.binding !== null) {
        if (
          deliveryId === null &&
          (arm.binding.hasObservedRecordingFiles || state === "cancelled" || state === "held")
        ) {
          recordConsumedBinding(arm, arm.binding, state);
          if (arm.retryWait?.retry) recordConsumedBinding(arm, arm.retryWait.retry, state);
        }
        excludeFolderFromWaitingArms(arm, arm.binding.id);
        claimedFolders.delete(folderKey(arm.binding.stats));
      }
      for (const recording of arm.handedOver) {
        recordConsumedBinding(arm, recording, state === "cancelled" ? state : "delivered");
      }
      if (deliveryId !== null) deliveredKeys.delete(`${armId}:${boundFolderId}:${deliveryId}`);
      losses.end(evidence, failureCode);
      arm.status = {
        ...arm.status,
        state,
        reason,
        ...(failureCode === null ? {} : { failureCode }),
      };
      syncWatchers();
      yield* dispatch({ type: "arm-ended", arm: arm.status });
      yield* logEnding(before, ending, arm.armedAwakeMs, failureCode, evidence.hadAudio);
      yield* saveConsumed;
    });

    /** Tells the owner something while `arm` waits. */
    const tellWaiting = (arm: Arm, reason: string) => {
      arm.status = { ...arm.status, reason };
      return dispatch({ type: "arm-updated", arm: arm.status });
    };

    /** The recording that `ended` waited for in vain stays its own, which later captures can't see. */
    const tellBelongsElsewhere = Effect.fnUntraced(function* (ended: Arm) {
      for (const arm of activeArms.values()) {
        const key = getSuperwhisperTargetKey(arm.status.target);
        if (arm.binding !== null || !sameRoot(arm.root, ended.root)) continue;
        if (isSuperwhisperKeyInThread(key, ended.status.target)) continue;
        yield* tellWaiting(arm, BELONGS_ELSEWHERE);
      }
    });

    /** Later captures are for the recording after the one that `arm` was still waiting for. */
    const dropAwaited = Effect.fnUntraced(function* (arm: Arm) {
      const isFirst = (other: Arm) => waitingForRecording(other) && sameRoot(other.root, arm.root);
      if ([...activeArms.values()].find(isFirst) !== arm) return;
      for (const id of (yield* Effect.promise(() => listFolders(arm.root))) ?? []) {
        if (arm.passed.get(id) === null) continue;
        if (arm.binding !== null && arm.binding.id !== id) {
          const path = NodePath.join(arm.root.dir, id);
          const found = yield* Effect.promise(() => readPathStats(path));
          const laterMs =
            found.kind === "ready" ? found.stats.birthtimeMs - arm.binding.stats.birthtimeMs : 0;
          // Its folder was a cancelled recording's, so this is already the next recording.
          if (laterMs > STRAY_FOLDER_MS) continue;
        }
        excludeFolderFromWaitingArms(arm, id);
      }
    });

    const expireStart = Effect.fnUntraced(function* (arm: Arm) {
      const awaited = arm.binding ?? arm.paused;
      // Empty for this long, its folder is that of a recording paused before its first files.
      const isPaused =
        awaited && Date.parse(nowWallIso()) - awaited.stats.birthtimeMs > EMPTY_FOLDER_MS;
      if (isPaused) {
        recordConsumedBinding(arm, "files" in awaited ? used(awaited) : awaited, "expired");
      }
      yield* dropAwaited(arm);
      yield* arm.rootLost
        ? finish(
            arm,
            "expired",
            "root_unavailable",
            yield* unlessNoAccess([arm.root.dir], "recordings_folder_unavailable"),
            ROOT_UNAVAILABLE,
          )
        : finish(
            arm,
            "expired",
            "expired_no_recording",
            "no_recording_started",
            "No Superwhisper recording started before the arm timed out.",
          );
      if (isPaused) yield* tellBelongsElsewhere(arm);
    });

    const expireCancelled = (arm: Arm) =>
      finish(
        arm,
        "expired",
        "expired_no_audio",
        "cancelled_before_audio",
        "The Superwhisper recording was cancelled before it had any audio.",
      );

    const deliver = Effect.fnUntraced(function* (
      arm: Arm,
      binding: Binding,
      { metaSha256, payload }: FinishedRecording,
    ) {
      const { armId, target, boundFolderId } = arm.status;
      const deliveryId = NodeCrypto.createHash("sha256")
        .update(`${armId}:${payload.folderId}:${metaSha256}`)
        .digest("hex")
        .slice(0, 24);
      const key = `${armId}:${boundFolderId}:${deliveryId}`;
      if (deliveredKeys.has(key)) return;
      const delivery: SuperwhisperDeliveryPayload = { armId, deliveryId, target, ...payload };
      // Neither transcription of a retried recording can be sent again. The last one is its own.
      arm.handedOver = arm.retryWait?.retry ? [arm.retryWait.retry, binding] : [binding];
      arm.retryWait = null;
      deliveredKeys.add(key);
      pendingDeliveries.set(armId, delivery);
      arm.status = { ...arm.status, state: "delivering", deliveryId };
      syncWatchers();
      yield* dispatch({ type: "arm-updated", arm: arm.status });
      yield* dispatch({ type: "delivery-ready", delivery });
    });

    /** Whether the same finished files have been seen for long enough to deliver them. */
    function isStable(binding: Binding, metaSha256: string, now: number): boolean {
      const fingerprint = `${metaSha256}|${binding.lastWavFingerprint}`;
      if (binding.stability?.fingerprint !== fingerprint) {
        binding.stability = { fingerprint, sinceMs: now };
        return false;
      }
      return now - binding.stability.sinceMs >= stabilityMs;
    }

    const getModeHints = async (recordingsDir: string): Promise<ModeHintsSnapshot> => {
      const directory = NodePath.resolve(recordingsDir, "..", "modes");
      const beforeDir = await readPathStats(directory);
      if (beforeDir.kind !== "ready" || !beforeDir.stats.isDirectory()) {
        modeHintsCache.delete(directory);
        return EMPTY_MODE_HINTS;
      }
      const beforeDirTuple = statTuple(beforeDir.stats);
      const cached = modeHintsCache.get(directory);
      if (cached !== undefined) {
        const lookupBeforeFsMs = nowFsMs();
        if (
          sameStatTuple(cached.dirStat, beforeDirTuple) &&
          areModeStatsSettled(cached.dirStat, cached.files, lookupBeforeFsMs)
        ) {
          const currentFiles = await snapshotModeFiles(directory);
          if (currentFiles !== null && sameModeFiles(cached.files, currentFiles)) {
            const afterDir = await readPathStats(directory);
            const lookupAfterFsMs = nowFsMs();
            if (
              afterDir.kind === "ready" &&
              afterDir.stats.isDirectory() &&
              sameStatTuple(cached.dirStat, afterDir.stats) &&
              areModeStatsSettled(cached.dirStat, cached.files, lookupAfterFsMs)
            ) {
              return cached.snapshot;
            }
          }
        }
        modeHintsCache.delete(directory);
      }

      const readStartedFsMs = nowFsMs();
      const result = await readSuperwhisperModeHintsWithStats(recordingsDir);
      const readFinishedFsMs = nowFsMs();
      const snapshot: ModeHintsSnapshot = { hints: result.hints, version: ++modeHintsVersion };
      if (
        result.cacheable &&
        result.dirStat !== null &&
        areModeStatsSettled(result.dirStat, result.files, readStartedFsMs) &&
        areModeStatsSettled(result.dirStat, result.files, readFinishedFsMs)
      ) {
        modeHintsCache.set(directory, {
          dirStat: result.dirStat,
          files: result.files,
          snapshot,
        });
      }
      return snapshot;
    };

    type RecentFolderObservation =
      | { readonly kind: "ready"; readonly recent: RecentFolder }
      | { readonly kind: "skip" | "root-invalid" };

    const observeRecentFolder = async (
      root: RecordingRoot,
      id: string,
      options: Parameters<typeof assessRecording>[1],
      hintsVersion: number | null,
      bounds: { readonly cutoffMs: number; readonly minCreatedAtMs?: number },
    ): Promise<RecentFolderObservation> => {
      const directory = NodePath.join(root.dir, id);
      const cached = finishedFolderCache.get(directory);
      if (cached !== undefined) {
        const lookupBeforeFsMs = nowFsMs();
        if (
          areFolderStatsSettled(
            cached.folderStat,
            cached.metaStat,
            cached.wavStat,
            lookupBeforeFsMs,
          )
        ) {
          const rootState = await readDirectory(root);
          if (rootState === "invalid" || rootState === "missing") {
            finishedFolderCache.delete(directory);
            return { kind: "root-invalid" };
          }
          if (rootState === "ready") {
            const before = await readPathStats(directory);
            if (before.kind === "ready" && before.stats.isDirectory()) {
              const { birthtimeMs, mtimeMs } = before.stats;
              if (Math.max(birthtimeMs, mtimeMs) < bounds.cutoffMs) {
                return { kind: "skip" };
              }
              const createdAtMs = birthtimeMs > 0 ? birthtimeMs : mtimeMs;
              if (bounds.minCreatedAtMs !== undefined && createdAtMs < bounds.minCreatedAtMs) {
                return { kind: "skip" };
              }
              if (sameStatTuple(cached.folderStat, before.stats)) {
                const [metaOk, wavOk] = await Promise.all([
                  matchesCachedFileStat(NodePath.join(directory, "meta.json"), cached.metaStat),
                  matchesCachedFileStat(NodePath.join(directory, "output.wav"), cached.wavStat),
                ]);
                if (metaOk && wavOk) {
                  const after = await readPathStats(directory);
                  const finalRootState = await readDirectory(root);
                  const lookupAfterFsMs = nowFsMs();
                  if (finalRootState === "invalid" || finalRootState === "missing") {
                    finishedFolderCache.delete(directory);
                    return { kind: "root-invalid" };
                  }
                  if (
                    finalRootState === "ready" &&
                    after.kind === "ready" &&
                    after.stats.isDirectory() &&
                    sameStatTuple(cached.folderStat, after.stats) &&
                    areFolderStatsSettled(
                      cached.folderStat,
                      cached.metaStat,
                      cached.wavStat,
                      lookupAfterFsMs,
                    )
                  ) {
                    const recent =
                      cached.modeProfile === options.modeProfile &&
                      hintsVersion !== null &&
                      cached.modeHintsVersion === hintsVersion
                        ? cached.recentFolder
                        : buildRecentFolder(cached.folder, options);
                    return recent === null ? { kind: "skip" } : { kind: "ready", recent };
                  }
                }
              }
            }
          }
        }
        finishedFolderCache.delete(directory);
      }

      let observed = await observeFolder(root, id, nowFsMs, {
        newFolder: true,
        cutoffMs: bounds.cutoffMs,
        ...(bounds.minCreatedAtMs === undefined ? {} : { minCreatedAtMs: bounds.minCreatedAtMs }),
      });
      for (let attempt = 1; observed.kind === "transient" && attempt < READ_ATTEMPTS; attempt++) {
        observed = await observeFolder(root, id, nowFsMs, {
          newFolder: true,
          cutoffMs: bounds.cutoffMs,
          ...(bounds.minCreatedAtMs === undefined ? {} : { minCreatedAtMs: bounds.minCreatedAtMs }),
        });
      }
      if (observed.kind === "root-invalid") return { kind: "root-invalid" };
      if (observed.kind !== "ready") return { kind: "skip" };
      const recent = buildRecentFolder(observed.folder, options);
      if (recent === null) return { kind: "skip" };
      const { folderStat, files, statsSettledAtRead } = observed.folder;
      const isAwaitingLlm =
        files.kind === "ready" && files.metadata.formatted && files.metadata.llmResult === null;
      if (
        recent.phase === "finished" &&
        !isAwaitingLlm &&
        statsSettledAtRead &&
        folderStat !== null &&
        files.metaStat !== null &&
        files.metaStat !== "missing" &&
        files.wavStat !== null
      ) {
        finishedFolderCache.set(directory, {
          folderStat,
          metaStat: files.metaStat,
          wavStat: files.wavStat,
          folder: observed.folder,
          modeProfile: options.modeProfile,
          modeHintsVersion: hintsVersion,
          recentFolder: recent,
        });
      }
      return { kind: "ready", recent };
    };

    const sortRecentCandidates = Effect.fnUntraced(function* (
      root: RecordingRoot,
      recentIds: ReadonlyArray<string>,
      cutoffMs: number,
    ) {
      const candidates: Array<{
        readonly id: string;
        readonly upperBoundMs: number;
        readonly knownCreatedAtMs?: number;
      }> = [];
      const nonNumericIds: string[] = [];
      for (const id of recentIds) {
        const timestamp = folderTimestampMs(id);
        if (timestamp !== null) {
          candidates.push({ id, upperBoundMs: timestamp + FOLDER_CLOCK_SKEW_MS });
        } else {
          nonNumericIds.push(id);
        }
      }
      if (nonNumericIds.length > 0) {
        yield* Effect.forEach(
          nonNumericIds,
          Effect.fnUntraced(function* (id: string) {
            const found = yield* Effect.promise(() => readPathStats(NodePath.join(root.dir, id)));
            if (found.kind === "transient") {
              candidates.push({ id, upperBoundMs: Number.POSITIVE_INFINITY });
              return;
            }
            if (found.kind !== "ready" || !found.stats.isDirectory()) return;
            if (Math.max(found.stats.birthtimeMs, found.stats.mtimeMs) < cutoffMs) return;
            const knownCreatedAtMs =
              found.stats.birthtimeMs > 0 ? found.stats.birthtimeMs : undefined;
            const upperBoundMs = knownCreatedAtMs ?? Number.POSITIVE_INFINITY;
            candidates.push({
              id,
              upperBoundMs,
              ...(knownCreatedAtMs === undefined ? {} : { knownCreatedAtMs }),
            });
          }),
          { concurrency: 8, discard: true },
        );
      }
      candidates.sort((left, right) =>
        left.upperBoundMs === right.upperBoundMs
          ? right.id.localeCompare(left.id)
          : right.upperBoundMs - left.upperBoundMs,
      );
      return candidates;
    });

    /**
     * Reads folders needed for `prepareArm`: once a newest non-imported, non-empty recording is
     * known, strictly older folders can only affect `prepareArm` if they are empty (`bothMissing`),
     * so checking `lstat` on `meta.json`/`output.wav` skips reading/hashing older finished folders.
     */
    const readArmBaselineFolders = Effect.fnUntraced(function* (
      root: RecordingRoot,
      ids: ReadonlyArray<string>,
      options: Parameters<typeof assessRecording>[1],
      hintsVersion: number | null,
    ) {
      const cutoffMs = Date.parse(nowWallIso()) - lookbackMs;
      const recentIds = ids.filter((id) => !isArchivedFolder(id, cutoffMs));
      if (recentIds.length === 0) return [] as RecentFolder[];
      const candidates = yield* sortRecentCandidates(root, recentIds, cutoffMs);
      const folders: RecentFolder[] = [];
      let newestNonEmptyMs = Number.NEGATIVE_INFINITY;
      let index = 0;
      let batchNumber = 0;

      const isOlderNonEmptyOrOld = async (
        candidate: (typeof candidates)[number],
        thresholdMs: number,
      ): Promise<boolean> => {
        const directory = NodePath.join(root.dir, candidate.id);
        let createdAtMs = candidate.knownCreatedAtMs;
        if (createdAtMs === undefined) {
          const found = await readPathStats(directory);
          if (found.kind === "ready" && found.stats.isDirectory()) {
            if (Math.max(found.stats.birthtimeMs, found.stats.mtimeMs) < cutoffMs) return true;
            createdAtMs =
              found.stats.birthtimeMs > 0 ? found.stats.birthtimeMs : found.stats.mtimeMs;
          } else if (found.kind !== "transient") {
            return true;
          }
        }
        if (createdAtMs === undefined || createdAtMs >= thresholdMs) return false;
        const meta = await readPathStats(NodePath.join(directory, "meta.json"));
        if (meta.kind === "ready") return true;
        if (meta.kind === "missing") {
          const wav = await readPathStats(NodePath.join(directory, "output.wav"));
          if (wav.kind === "ready") return true;
        }
        return false;
      };

      while (index < candidates.length) {
        const currentThresholdMs = newestNonEmptyMs;
        if (currentThresholdMs > candidates[index]!.upperBoundMs) {
          // Every remaining candidate is strictly older than `newestNonEmptyMs`; only empty
          // (`bothMissing`) folders still matter for `prepareArm`.
          const remaining = candidates.slice(index);
          yield* Effect.forEach(
            remaining,
            Effect.fnUntraced(function* (candidate) {
              if (
                yield* Effect.promise(() => isOlderNonEmptyOrOld(candidate, currentThresholdMs))
              ) {
                return;
              }
              const outcome = yield* Effect.promise(() =>
                observeRecentFolder(root, candidate.id, options, hintsVersion, { cutoffMs }),
              );
              if (outcome.kind === "ready") folders.push(outcome.recent);
            }),
            { concurrency: 8, discard: true },
          );
          break;
        }

        const batchLimit = batchNumber < 2 ? 1 : 4;
        const batch = candidates.slice(index, index + batchLimit);
        index += batch.length;
        batchNumber += 1;
        const outcomes = yield* Effect.forEach(
          batch,
          Effect.fnUntraced(function* (candidate) {
            if (
              currentThresholdMs !== Number.NEGATIVE_INFINITY &&
              (yield* Effect.promise(() => isOlderNonEmptyOrOld(candidate, currentThresholdMs)))
            ) {
              return { kind: "skip" as const };
            }
            return yield* Effect.promise(() =>
              observeRecentFolder(root, candidate.id, options, hintsVersion, { cutoffMs }),
            );
          }),
          { concurrency: batch.length },
        );
        for (const outcome of outcomes) {
          if (outcome.kind !== "ready") continue;
          const folder = outcome.recent;
          folders.push(folder);
          if (
            !folder.imported &&
            folder.phase !== "empty" &&
            folder.createdAtMs > newestNonEmptyMs
          ) {
            newestNonEmptyMs = folder.createdAtMs;
          }
        }
      }
      return folders;
    });

    const readRecentFolders = Effect.fnUntraced(function* (
      root: RecordingRoot,
      ids: ReadonlyArray<string>,
      options: Parameters<typeof assessRecording>[1],
      hintsVersion: number | null = null,
    ) {
      const cutoffMs = Date.parse(nowWallIso()) - lookbackMs;
      const folders: RecentFolder[] = [];
      yield* Effect.forEach(
        ids.filter((id) => !isArchivedFolder(id, cutoffMs)),
        Effect.fnUntraced(function* (id: string) {
          const outcome = yield* Effect.promise(() =>
            observeRecentFolder(root, id, options, hintsVersion, { cutoffMs }),
          );
          if (outcome.kind === "ready") folders.push(outcome.recent);
        }),
        { concurrency: 8, discard: true },
      );
      return folders;
    });

    /** Whether it has the size of a finished recording, so that it is an import of that one. */
    const isKnownCopy = Effect.fnUntraced(function* (
      {
        root,
        modeHints,
        modeHintsVersion: version,
      }: Pick<Arm, "root" | "modeHints" | "modeHintsVersion">,
      { id, stats, files }: RecordingFolder,
    ) {
      const ids = (yield* Effect.promise(() => listFolders(root))) ?? [];
      const folders = yield* readRecentFolders(
        root,
        ids,
        { modeProfile: "auto", modeHints },
        version,
      );
      const audioBytes = files.wavStats?.size ?? null;
      return isCopyOfFinished({ id, createdAtMs: stats.birthtimeMs, audioBytes }, folders);
    });

    /** Holds a long recording's finished transcript until its second transcription replaces it. */
    const scanRetry = Effect.fnUntraced(function* (arm: Arm, binding: Binding, wait: RetryWait) {
      const now = nowAwakeMs();
      const sendFirst = Effect.suspend(() => {
        if (wait.lastExpectedAtMs !== null) arm.notice ??= NO_FULL_TRANSCRIPT;
        return deliver(arm, binding, wait.first);
      });
      if (now - wait.sinceMs >= retryTotalTimeoutMs) return yield* sendFirst;

      const ids = (yield* Effect.promise(() => listFolders(arm.root))) ?? [];
      const folders = yield* readRecentFolders(
        arm.root,
        ids,
        { modeProfile: "auto", modeHints: arm.modeHints },
        arm.modeHintsVersion,
      );
      const jarvis = yield* autoRetranscribe;
      if (jarvis !== "off") wait.lastExpectedAtMs = now;
      // Without Jarvis, an import of the same size is somebody else's.
      const match = wait.lastExpectedAtMs === null ? null : findRetry(wait.source, folders);
      if (match === "ambiguous") {
        arm.notice = UNCLEAR_FULL_TRANSCRIPT;
        return yield* sendFirst;
      }
      if (match !== null) wait.lastExpectedAtMs = now;
      if (match !== null && match.id !== wait.retry?.id) {
        wait.retry = newBinding(match.folder, now, nowWallMs());
      }

      const { retry } = wait;
      if (retry === null) {
        if (
          jarvis === "off" &&
          now - (wait.lastExpectedAtMs ?? wait.sinceMs) >= retryOffConfirmMs
        ) {
          return yield* sendFirst;
        }
        const wallNow = Date.parse(nowWallIso());
        if (jarvis === "busy" || folders.some((folder) => wallNow < folder.delaysImportUntilMs)) {
          wait.idleSinceMs = null;
          return;
        }
        wait.idleSinceMs ??= now;
        if (now - wait.idleSinceMs >= retryStartGraceMs) return yield* sendFirst;
        return;
      }

      const observed = yield* Effect.promise(() =>
        observeBoundFolder(arm.root, retry, false, nowFsMs),
      );
      if (
        observed.kind === "missing" ||
        observed.kind === "invalid" ||
        observed.kind === "root-invalid"
      )
        return yield* sendFirst;
      if (observed.kind === "ready") {
        const { files } = observed.folder;
        if (files.wavObserved && files.wavStats?.size !== wait.source.audioBytes) {
          // Only half of a longer import had this size.
          wait.retry = null;
          return;
        }
        trackProgress(retry, files, now);
        const { modeProfile } = arm.status;
        const result = assessRecording(files, { modeProfile, modeHints: arm.modeHints });
        const second = finishedRecording(retry.id, result, wait.spoken);
        if (second !== null) {
          if (!isStable(retry, second.metaSha256, now)) return;
          return yield* second.payload.text === "" ? sendFirst : deliver(arm, binding, second);
        }
      }
      retry.stability = null;
      if (now - retry.lastProgressAtMs >= quietLimitMs(retry.audioMs)) return yield* sendFirst;
    });

    /**
     * Whether a folder that appeared after `arm` was armed holds only what was written before that.
     * Then it was moved or copied here, and nobody said its words for this capture. A copy can have
     * a new folder, so only an empty one goes by the folder's own time.
     */
    function predatesArm(arm: Arm, { id, stats, files }: RecordingFolder): boolean {
      if (arm.knownIds.has(id)) return false;
      const { wavStats, metaMtimeMs } = files;
      const writtenAtMs = files.bothMissing
        ? stats.birthtimeMs
        : Math.max(wavStats?.mtimeMs ?? 0, metaMtimeMs ?? 0);
      return writtenAtMs > 0 && writtenAtMs < arm.armedAtMs - FILE_TIME_MARGIN_MS;
    }

    /** Leaves a folder from before `arm` alone for good, or until an unfinished recording goes on. */
    function passMovedFolder(arm: Arm, { id, files }: RecordingFolder) {
      const { modeProfile } = arm.status;
      const result = assessRecording(files, { modeProfile, modeHints: arm.modeHints });
      arm.passed.set(id, recordingPhase(result) === "finished" ? null : filesFingerprint(files));
    }

    /** Puts an arm back in line after its folder turned out not to be a live recording. */
    const releaseBinding = Effect.fnUntraced(function* (
      arm: Arm,
      binding: Binding,
      reason: string | null = null,
    ) {
      if (arm.exactRecording) {
        return yield* finish(
          arm,
          "held",
          "held_unverified",
          "recording_unverified",
          reason ?? DETECTED_RECORDING_UNVERIFIED,
        );
      }
      claimedFolders.delete(folderKey(binding.stats));
      arm.binding = null;
      if (startExpired(arm)) return yield* expireStart(arm);
      arm.status = {
        ...arm.status,
        state: "armed",
        boundFolderId: null,
        boundAt: null,
        modeName: null,
        languageModelName: null,
        reason,
      };
      yield* dispatch({ type: "arm-updated", arm: arm.status });
      return "search" as const;
    });

    /** Makes `arm` take the recording it was meant for, now that `importId` is no recording. */
    function passImport(arm: Arm, importId: string): boolean {
      const { beforeImport } = arm;
      if (beforeImport?.importId !== importId) return false;
      arm.beforeImport = null;
      // Null once another capture took it.
      return arm.passed.get(beforeImport.id) !== null && arm.passed.delete(beforeImport.id);
    }

    function commitBinding(arm: Arm, binding: Binding) {
      binding.hasObservedRecordingFiles = true;
      excludeFolderFromWaitingArms(arm, binding.id);
    }

    function bind(arm: Arm, folder: RecordingFolder, now: number) {
      if (arm.binding !== null) {
        claimedFolders.delete(folderKey(arm.binding.stats));
        arm.passed.set(arm.binding.id, null);
        excludeFolderFromWaitingArms(arm, arm.binding.id);
      }
      arm.binding = newBinding(folder, now, nowWallMs());
      trackProgress(arm.binding, folder.files, now);
      claimedFolders.set(folderKey(folder.stats), arm.binding);
      // Superwhisper can abandon an empty folder before writing to a different one.
      if (folder.files.hasRecordingFiles) commitBinding(arm, arm.binding);
      arm.status = {
        ...arm.status,
        state: "bound",
        boundFolderId: folder.id,
        boundAt: nowWallIso(),
        modeName: folder.files.kind === "ready" ? folder.files.metadata.modeName : null,
        languageModelName:
          folder.files.kind === "ready" ? folder.files.metadata.languageModelName : null,
        reason: null,
      };
    }

    const scanBound = Effect.fnUntraced(function* (arm: Arm, binding: Binding) {
      const observed = yield* Effect.promise(() =>
        observeBoundFolder(arm.root, binding, !binding.hasObservedRecordingFiles, nowFsMs),
      );
      const now = nowAwakeMs();
      if (observed.kind === "missing" && !binding.hasObservedRecordingFiles) {
        const emptyMs = Date.parse(nowWallIso()) - binding.stats.birthtimeMs;
        if (emptyMs > STRAY_FOLDER_MS) return yield* expireCancelled(arm);
        return yield* releaseBinding(arm, binding);
      }
      if (
        observed.kind === "missing" ||
        observed.kind === "invalid" ||
        observed.kind === "root-invalid"
      ) {
        return yield* finish(
          arm,
          "held",
          "held_recording_lost",
          observed.kind === "missing" ? "recording_folder_missing" : "recording_folder_changed",
          "The bound Superwhisper recording folder disappeared or changed.",
        );
      }

      const previousStatus = arm.status;
      if (observed.kind === "ready") {
        const { files, stats } = observed.folder;
        const liveMs = binding.boundAudioMs + binding.lastReadAtMs - binding.boundAtMs;
        if (isImportedRecording(observed.folder, liveMs)) {
          return yield* releaseBinding(arm, binding);
        }
        if (isUnclearAfterSleep(observed.folder, liveMs, binding.firstAudioAtMs)) {
          return yield* (yield* isKnownCopy(arm, observed.folder))
            ? releaseBinding(arm, binding)
            : finish(
                arm,
                "held",
                "held_ambiguous_import",
                "recording_unclear_after_sleep",
                UNCLEAR_AFTER_SLEEP,
                {
                  ...captureEvidence(arm),
                  ...recordingEvidence({ stats, audioMs: files.audioMs }),
                },
              );
        }
        if (files.wavStats !== null) binding.firstAudioAtMs ??= nowWallMs();
        // A copy only gets its old times back once each file is complete.
        if (predatesArm(arm, observed.folder)) {
          passMovedFolder(arm, observed.folder);
          return yield* releaseBinding(arm, binding);
        }
        if (!binding.hasObservedRecordingFiles && files.hasRecordingFiles) {
          commitBinding(arm, binding);
        } else if (!binding.hasObservedRecordingFiles && files.hasInvalidRecordingFile) {
          return yield* finish(
            arm,
            "held",
            "held_recording_lost",
            yield* unlessNoAccess(
              [arm.root.dir, NodePath.join(arm.root.dir, binding.id)],
              "recording_file_invalid",
            ),
            "The bound Superwhisper recording folder disappeared or changed.",
            // Superwhisper only writes files once a recording has run for a while.
            { ...captureEvidence(arm), hadAudio: true },
          );
        }
        trackProgress(binding, files, now);
        const result = assessRecording(files, {
          modeProfile: arm.status.modeProfile,
          modeHints: arm.modeHints,
        });
        if (result.kind === "ready") {
          const { modeName, languageModelName } = result.metadata;
          if (
            modeName !== arm.status.modeName ||
            languageModelName !== arm.status.languageModelName
          ) {
            arm.status = { ...arm.status, modeName, languageModelName };
          }
          const spoken: SpokenClock = {
            folderBirthtimeMs: stats.birthtimeMs,
            wavMtimeMs: result.wavStats?.mtimeMs ?? null,
          };
          const first = finishedRecording(binding.id, result, spoken);
          if (first !== null) {
            if (isStable(binding, first.metaSha256, now)) {
              const { audioMs, metaMtimeMs } = result;
              const audioBytes = result.wavStats?.size;
              if (first.payload.text === "" && audioMs !== null && audioMs < NO_AUDIO_MS) {
                if (arm.exactRecording) {
                  return yield* finish(
                    arm,
                    "held",
                    "held_no_audio",
                    "failed_before_audio",
                    "The Superwhisper recording failed before it had any audio.",
                  );
                }
                // Nothing was said, so the owner tries again for the same thread.
                arm.passed.set(binding.id, null);
                arm.failed = true;
                arm.startClockMs = now;
                return yield* releaseBinding(arm, binding, RECORDING_FAILED);
              }
              if (
                audioMs === null ||
                audioMs <= LONG_RECORDING_MS ||
                metaMtimeMs === null ||
                audioBytes === undefined ||
                first.payload.text === ""
              ) {
                return yield* deliver(arm, binding, first);
              }
              arm.retryWait = {
                first,
                source: { id: binding.id, audioBytes, finishedAtMs: metaMtimeMs },
                spoken,
                sinceMs: now,
                lastExpectedAtMs: null,
                idleSinceMs: null,
                retry: null,
              };
              return yield* scanRetry(arm, binding, arm.retryWait);
            }
            arm.status = { ...arm.status, state: "stabilizing" };
            if (
              previousStatus.state !== arm.status.state ||
              previousStatus.modeName !== modeName ||
              previousStatus.languageModelName !== languageModelName
            ) {
              yield* dispatch({ type: "arm-updated", arm: arm.status });
            }
            return;
          }
        }
      }

      // One failed read must not expire a transcript that was already finished.
      const wasFinished = binding.stability !== null;
      binding.stability = null;
      if (startExpired(arm)) return yield* expireStart(arm);
      if (
        binding.hasObservedRecordingFiles &&
        !wasFinished &&
        now - binding.lastProgressAtMs >= quietLimitMs(binding.audioMs)
      ) {
        yield* finish(
          arm,
          "expired",
          "expired_stalled",
          "recording_stalled",
          "The bound Superwhisper recording stopped making progress.",
        );
        return yield* tellBelongsElsewhere(arm);
      }
      if (arm.status.state !== "bound") arm.status = { ...arm.status, state: "bound" };
      if (arm.status !== previousStatus) yield* dispatch({ type: "arm-updated", arm: arm.status });
      if (!arm.exactRecording && observed.kind === "ready" && !binding.hasObservedRecordingFiles)
        return "search" as const;
    });

    const scan = Effect.gen(function* () {
      const foldersByRoot = new Map<string, string[] | null>();
      const rootsWithWaitingArm = new Set<string>();
      // Map iteration is insertion ordered. Concurrent arm calls take the same mutex.
      for (const arm of activeArms.values()) {
        if (!canScan(arm)) continue;
        const sinceArmedMs = nowAwakeMs() - arm.armedAwakeMs;
        arm.armedAtMs = Math.min(arm.armedAtMs, Date.parse(nowWallIso()) - sinceArmedMs);
        const key = folderKey(arm.root.stats);
        const noteWaiting = () => {
          if (activeArms.has(arm.status.armId) && waitingForRecording(arm)) {
            rootsWithWaitingArm.add(key);
          }
        };
        if (arm.binding !== null) {
          if (arm.retryWait !== null) {
            yield* scanRetry(arm, arm.binding, arm.retryWait);
            continue;
          }
          if ((yield* scanBound(arm, arm.binding)) !== "search") {
            noteWaiting();
            continue;
          }
        }
        if (startExpired(arm)) {
          yield* expireStart(arm);
          continue;
        }
        if (rootsWithWaitingArm.has(key)) {
          noteWaiting();
          continue;
        }

        if (!foldersByRoot.has(key)) {
          foldersByRoot.set(key, yield* Effect.promise(() => listFolders(arm.root)));
        }
        const ids = foldersByRoot.get(key);
        arm.rootLost = !ids;
        if (!ids) {
          noteWaiting();
          continue;
        }
        const started: RecordingFolder[] = [];
        const empty: RecordingFolder[] = [];
        let searchAgain = false;
        const freshSinceMs = Date.parse(nowWallIso()) - EMPTY_FOLDER_MS;
        let newestEmptyMs = arm.binding?.stats.birthtimeMs ?? -Infinity;
        for (const id of ids) {
          if (id === arm.binding?.id) continue;
          const quietFiles = arm.passed.get(id);
          if (quietFiles === null) continue;
          if (consumedLedger.isSent(arm.root.dir, id)) {
            arm.passed.set(id, null);
            continue;
          }
          const observed = yield* Effect.promise(() =>
            observeFolder(arm.root, id, nowFsMs, { newFolder: true }),
          );
          if (observed.kind !== "ready") continue;
          const { folder } = observed;
          const { files } = folder;
          const candidateKey = folderKey(folder.stats);
          // Read again next time: a clock that was set back only looks like an import at first.
          if (isImportedRecording(folder)) {
            searchAgain ||= passImport(arm, id);
            continue;
          }
          // A new folder that an ended capture had is that one's recording, renamed.
          const wasUsed = arm.knownIds.has(id)
            ? consumedLedger.isSent(arm.root.dir, id, candidateKey)
            : consumedLedger.isConsumed(arm.root.dir, id, candidateKey);
          if (wasUsed || isHandedOver(candidateKey)) {
            arm.passed.set(id, null);
            continue;
          }
          if (isUnclearAfterSleep(folder) && (yield* isKnownCopy(arm, folder))) {
            searchAgain ||= passImport(arm, id);
            arm.passed.set(id, null);
            continue;
          }
          if (files.bothMissing) newestEmptyMs = Math.max(newestEmptyMs, folder.stats.birthtimeMs);
          const claim = claimedFolders.get(candidateKey);
          if (claim) {
            if (claim.hasObservedRecordingFiles) arm.passed.set(id, null);
            continue;
          }
          if (predatesArm(arm, folder)) {
            passMovedFolder(arm, folder);
            continue;
          }
          if (quietFiles !== undefined) {
            const isRead = files.wavObserved && files.metaObserved;
            const unchanged = [wavFingerprint(files.wavStats), filesFingerprint(files)];
            if (isRead && !unchanged.includes(quietFiles)) started.push(folder);
          } else if (files.hasRecordingFiles) started.push(folder);
          else if (files.bothMissing) empty.push(folder);
        }
        if (searchAgain) {
          noteWaiting();
          requestScan();
          continue;
        }
        if (startExpired(arm)) {
          yield* expireStart(arm);
          continue;
        }
        const { binding } = arm;
        const emptySinceMs = Date.parse(nowWallIso()) - EMPTY_IMPORT_MS;
        // After a new folder an older transcript can still change. If its audio did too, it was the
        // recording that ran when this was armed.
        const isSuperseded = ({ id, stats, files }: RecordingFolder) =>
          arm.passed.get(id)?.startsWith(wavFingerprint(files.wavStats)) === true &&
          newestEmptyMs > Math.max(stats.birthtimeMs, freshSinceMs);
        const folder =
          started.filter((candidate) => !isSuperseded(candidate)).sort(oldestFirst)[0] ??
          empty
            .sort(oldestFirst)
            .find(
              ({ stats }) =>
                binding === null ||
                (stats.birthtimeMs - binding.stats.birthtimeMs > STRAY_FOLDER_MS &&
                  stats.birthtimeMs < emptySinceMs),
            );
        if (folder !== undefined) {
          // The original folder may have received its first write during the root scan.
          if (arm.binding !== null && (yield* scanBound(arm, arm.binding)) !== "search") {
            noteWaiting();
            continue;
          }
          if (startExpired(arm)) {
            yield* expireStart(arm);
            continue;
          }
          const emptyMs = folder.stats.birthtimeMs - (arm.binding ?? folder).stats.birthtimeMs;
          if (emptyMs > STRAY_FOLDER_MS) {
            // The next recording can be meant for another thread.
            yield* expireCancelled(arm);
            continue;
          }
          if (isUnclearAfterSleep(folder)) {
            recordConsumedBinding(arm, used(folder), "held");
            excludeFolderFromWaitingArms(arm, folder.id);
            yield* finish(
              arm,
              "held",
              "held_ambiguous_import",
              "recording_unclear_after_sleep",
              UNCLEAR_AFTER_SLEEP,
              {
                ...captureEvidence(arm),
                ...recordingEvidence({ stats: folder.stats, audioMs: folder.files.audioMs }),
              },
            );
            continue;
          }
          bind(arm, folder, nowAwakeMs());
          yield* dispatch({ type: "arm-updated", arm: arm.status });
        }
        noteWaiting();
      }
    }).pipe(Effect.withSpan("desktop.superwhisper.scan"));

    /** Makes captures that still wait look in `root`, where Superwhisper records now. */
    const moveWaitingArms = Effect.fnUntraced(function* (root: RecordingRoot) {
      for (const arm of activeArms.values()) {
        const isSame = sameRoot(arm.root, root);
        if (!canFollowRoot(arm) || (isSame && arm.root.dir === root.dir)) continue;
        const ids = yield* Effect.promise(() => listFolders(root));
        if (ids === null) return;
        const { hints, version } = yield* Effect.promise(() => getModeHints(root.dir));
        arm.root = root;
        arm.rootLost = false;
        arm.modeHints = hints;
        arm.modeHintsVersion = version;
        // A folder that was only moved still has everything this knows.
        if (isSame) continue;
        // What was written before it was armed is passed over as if it had been moved in. Going by
        // their names too skips old recordings that were copied here with new dates.
        const old = ids.filter((id) => isArchivedFolder(id, arm.armedAtMs));
        arm.passed = new Map(old.map((id) => [id, null]));
        arm.knownIds = new Set();
        arm.beforeImport = null;
        arm.paused = null;
      }
      syncWatchers();
    });

    /** Reads the setting without the mutex, because that can take seconds. */
    const followRoot = Effect.gen(function* () {
      const waiting = [...activeArms.values()].filter(canFollowRoot);
      if (waiting.length === 0) return;
      const now = nowAwakeMs();
      const isLost = waiting.some(({ rootLost }) => rootLost);
      if (now - lastFollowMs < (isLost ? FOLLOW_LOST_ROOT_MS : FOLLOW_ROOT_MS)) return;
      lastFollowMs = now;
      const overrideDir = (yield* settings.get).superwhisperRecordingsDir ?? null;
      const dir = yield* Effect.promise(() =>
        findCurrentRecordingsDir({ platform, homeDir, overrideDir, readAppFolderDirectory }),
      );
      if (dir === null) return;
      const found = yield* Effect.promise(() => readPathStats(dir));
      if (found.kind !== "ready" || !found.stats.isDirectory()) return;
      yield* mutex.withPermit(moveWaitingArms({ dir, stats: found.stats }));
    });
    const scanNow = Effect.sync(noteSleep).pipe(
      Effect.andThen(followRoot),
      Effect.andThen(
        mutex.withPermit(
          scan.pipe(
            Effect.andThen(
              Effect.sync(() => losses.track([...activeArms.values()].map(captureEvidence))),
            ),
          ),
        ),
      ),
    );

    const logQuit = Effect.suspend(() =>
      Effect.forEach(
        [...activeArms.values()],
        (arm) => {
          const { phase, hadAudio } = captureEvidence(arm);
          const code = phase === "delivering" ? "delivery_unacknowledged" : "app_closed";
          return logEnding(arm.status, "app_quit", arm.armedAwakeMs, code, hadAudio);
        },
        { discard: true },
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeArms.clear();
        claimedFolders.clear();
        pendingDeliveries.clear();
        deliveredKeys.clear();
        finishedFolderCache.clear();
        modeHintsCache.clear();
        detectedRecordings.clear();
        syncWatchers();
      }).pipe((clear) => logQuit.pipe(Effect.andThen(clear), Effect.andThen(saveConsumed))),
    );
    yield* Effect.forever(Queue.take(scanRequests).pipe(Effect.andThen(scanNow))).pipe(
      Effect.forkScoped,
    );

    const resolveRoot = (overrideDir?: string | null) =>
      Effect.promise(() =>
        resolveSuperwhisperRoot({
          platform,
          homeDir,
          overrideDir: overrideDir ?? null,
          readAppFolderDirectory,
        }),
      );
    const getRoot = settings.get.pipe(
      Effect.flatMap((value) => resolveRoot(value.superwhisperRecordingsDir)),
    );

    // Only the mutex owner can prepare an arm. Cancellation must be able to
    // interrupt the read-only baseline without waiting for that same permit.
    let preparing: {
      status: SuperwhisperArmStatus;
      cancel: Deferred.Deferred<void>;
    } | null = null;

    // A scan can change several claims. Wait for it to finish, but let reads
    // through while setup holds the permit just to inspect the recording history.
    const readSnapshot = <A>(read: () => A) => {
      const serialized = mutex.withPermit(Effect.sync(read));
      return Effect.suspend(() => (preparing === null ? serialized : Effect.succeed(read())));
    };
    const listActiveArms = readSnapshot(() => {
      const statuses = [...activeArms.values()].map((arm) => arm.status);
      // The renderer treats an absent arm as ended, even during setup.
      if (preparing?.status.state === "armed") statuses.push(preparing.status);
      return statuses;
    });

    const prepareArm = Effect.fnUntraced(function* (
      status: SuperwhisperArmStatus,
      recordingIdentity: string | undefined,
      /** What it found out, which is all that is left when it fails. */
      seen: SetupEvidence,
    ) {
      const detected =
        recordingIdentity === undefined ? undefined : detectedRecordings.get(recordingIdentity);
      if (detected !== undefined) {
        seen.recording = { stats: detected.folderStats, audioMs: detected.audioMs };
      }
      if (recordingIdentity !== undefined && detected === undefined) {
        return DETECTED_RECORDING_UNVERIFIED;
      }
      const resolution = yield* getRoot;
      if (resolution.candidates.length > 0) seen.directories = resolution.candidates;
      if (resolution.recordingsDir === null) return resolution.message ?? ROOT_UNAVAILABLE;
      const dir = NodePath.resolve(resolution.recordingsDir);
      const stats = yield* Effect.promise(() => readPathStats(dir));
      if (stats.kind !== "ready" || !stats.stats.isDirectory()) return ROOT_UNAVAILABLE;
      const root = { dir, stats: stats.stats };
      // Without birth times we cannot tell whether the filesystem reused an inode.
      if (
        detected &&
        (dir !== detected.root.dir ||
          detected.root.stats.birthtimeMs <= 0 ||
          detected.folderStats.birthtimeMs <= 0 ||
          !sameRoot(root, detected.root))
      ) {
        return DETECTED_RECORDING_UNVERIFIED;
      }
      const ids = detected ? [] : yield* Effect.promise(() => listFolders(root));
      if (ids === null) return ROOT_UNAVAILABLE;
      const { hints: modeHints, version: modeHintsVersion } = yield* Effect.promise(() =>
        getModeHints(dir),
      );
      const options = { modeProfile: status.modeProfile, modeHints };
      if (detected) {
        const observed = yield* Effect.promise(() =>
          observeFolder(root, detected.folderId, nowFsMs, {
            boundTo: detected.folderStats,
            provisional: true,
          }),
        );
        if (observed.kind !== "ready") return DETECTED_RECORDING_UNVERIFIED;
        const { folder } = observed;
        seen.recording = { stats: folder.stats, audioMs: folder.files.audioMs ?? detected.audioMs };
        const recent = buildRecentFolder(folder, options);
        if (recent === null || recent.imported || isUnclearAfterSleep(folder)) {
          return DETECTED_RECORDING_UNVERIFIED;
        }
        if (isUsedUp(root, folder, status.target) || isTaken(root, folder)) {
          return DETECTED_RECORDING_TAKEN;
        }
        return {
          root,
          modeHints,
          modeHintsVersion,
          passed: new Map<string, string | null>(),
          knownIds: new Set([detected.folderId]),
          beforeImport: null,
          paused: null,
          liveFolder: folder,
          isElsewhere: false,
        };
      }

      const armedAtMs = Date.parse(status.armedAt);
      const baseline: RecentFolder[] = [];
      for (const recent of yield* readArmBaselineFolders(root, ids, options, modeHintsVersion)) {
        const { imported, folder } = recent;
        if (imported) continue;
        const search = { root, modeHints, modeHintsVersion };
        if (isUnclearAfterSleep(folder) && (yield* isKnownCopy(search, folder))) continue;
        baseline.push(recent);
      }
      const folders = baseline.map((folder) => {
        const { id, stats } = folder.folder;
        const finishedAfterMs = (folder.finishedAtMs ?? 0) - armedAtMs;
        // Finished while this arm was being set up, so it was still running when it was pressed.
        const finishedDuringSetup = finishedAfterMs > 0 && finishedAfterMs <= armStartTimeoutMs;
        const justFinished = finishedAfterMs <= 0 && finishedAfterMs >= -JUST_FINISHED_MS;
        // Either way the press and the end of its transcription crossed, which gives no capture a
        // recording that another one already had.
        return (finishedDuringSetup || justFinished) &&
          !consumedLedger.isConsumed(dir, id, folderKey(stats))
          ? { ...folder, phase: "unfinished" as const }
          : folder;
      });
      if ((yield* Effect.promise(() => readDirectory(root))) !== "ready") return ROOT_UNAVAILABLE;

      const passed = new Map<string, string | null>(ids.map((id) => [id, null]));
      const wallNow = Date.parse(nowWallIso());
      const canTake = ({ folder }: RecentFolder) => !isUsedUp(root, folder, status.target);
      const newest = newestRecording(folders, wallNow);
      const last = folders.toSorted((left, right) => right.createdAtMs - left.createdAtMs)[0];
      const isElsewhere =
        last !== undefined &&
        last.phase !== "finished" &&
        consumedLedger.isExpiredForOther(dir, last.id, folderKey(last.folder.stats), status.target);
      let liveFolder: RecordingFolder | undefined;
      let paused: RecordingFolder | null = null;
      let beforeImport: Arm["beforeImport"] = null;
      if (newest !== null && newest.phase !== "finished" && canTake(newest)) {
        const { id, folder } = newest;
        if (!isActive(newest, wallNow)) {
          // Paused, or from before a sleep: it is only known to be live once its files change.
          passed.set(id, filesFingerprint(folder.files));
          paused = folder;
        } else if (isUnclearAfterSleep(folder)) {
          seen.recording = { stats: folder.stats, audioMs: folder.files.audioMs };
          return UNCLEAR_AFTER_SLEEP;
        } else {
          liveFolder = folder;
        }
      }
      for (const other of folders.sort((left, right) => left.createdAtMs - right.createdAtMs)) {
        if (other.phase !== "empty" || !canTake(other)) continue;
        // Left behind, or paused before its first files: only those can tell.
        passed.set(other.id, wavFingerprint(null));
        if (other.createdAtMs > (newest?.createdAtMs ?? 0)) paused = other.folder;
      }
      if (newest?.phase === "empty") {
        passed.delete(newest.id);
        // It can also be a stray folder, or an import that Jarvis starts while a recording runs or
        // is transcribed. Then the capture is for the recording before it: at once if that is an
        // import, and otherwise once its audio changes.
        const running = newestRecording(
          folders.filter(({ phase }) => phase !== "empty"),
          wallNow,
        );
        if (running?.phase === "unfinished" && canTake(running)) {
          const { id, folder } = running;
          passed.set(id, wavFingerprint(folder.files.wavStats));
          if (isActive(running, wallNow)) beforeImport = { importId: newest.id, id };
        }
      }
      return {
        root,
        modeHints,
        modeHintsVersion,
        passed,
        knownIds: new Set(ids),
        beforeImport,
        paused,
        liveFolder,
        isElsewhere,
      };
    });

    // Skips the mutex: an arm can hold it for its whole setup, and this only reads.
    const detectRecording = Effect.gen(function* () {
      const none: SuperwhisperRecordingCheck = { available: false };
      const resolution = yield* getRoot;
      if (resolution.recordingsDir === null) return none;
      const dir = NodePath.resolve(resolution.recordingsDir);
      const stats = yield* Effect.promise(() => readPathStats(dir));
      if (stats.kind !== "ready" || !stats.stats.isDirectory()) return none;
      const root = { dir, stats: stats.stats };
      const ids = (yield* Effect.promise(() => listFolders(root))) ?? [];
      const wallNow = Date.parse(nowWallIso());
      const cutoffMs = wallNow - lookbackMs;
      const recentIds = ids.filter((id) => !isArchivedFolder(id, cutoffMs));
      if (recentIds.length === 0) return none;

      const { hints: modeHints, version: modeHintsVersion } = yield* Effect.promise(() =>
        getModeHints(dir),
      );
      const options = { modeProfile: "auto" as const, modeHints };
      const candidates = yield* sortRecentCandidates(root, recentIds, cutoffMs);

      let newest: RecentFolder | null = null;
      let index = 0;
      let batchNumber = 0;
      while (index < candidates.length) {
        const nextCandidate = candidates[index]!;
        if (newest !== null && newest.createdAtMs > nextCandidate.upperBoundMs) break;
        const batchLimit = batchNumber < 2 ? 1 : 4;
        const batch: Array<{ readonly id: string; readonly upperBoundMs: number }> = [];
        while (index < candidates.length && batch.length < batchLimit) {
          const candidate = candidates[index]!;
          if (newest !== null && newest.createdAtMs > candidate.upperBoundMs) break;
          batch.push(candidate);
          index += 1;
        }
        if (batch.length === 0) break;
        batchNumber += 1;
        const currentNewest: RecentFolder | null = newest;
        const minCreatedAtMs: number | undefined = currentNewest?.createdAtMs;
        const observedBatch: ReadonlyArray<RecentFolderObservation> = yield* Effect.forEach(
          batch,
          (candidate) =>
            Effect.promise(() =>
              observeRecentFolder(root, candidate.id, options, modeHintsVersion, {
                cutoffMs,
                ...(minCreatedAtMs === undefined ? {} : { minCreatedAtMs }),
              }),
            ),
          { concurrency: batch.length },
        );
        for (const outcome of observedBatch) {
          if (outcome.kind === "root-invalid") return none;
          if (outcome.kind !== "ready") continue;
          const folder = outcome.recent;
          if (folder.imported) continue;
          const isStray = folder.phase === "empty" && !isActive(folder, wallNow);
          if (!isStray && folder.createdAtMs > (newest?.createdAtMs ?? Number.NEGATIVE_INFINITY)) {
            newest = folder;
          }
        }
      }

      if (newest === null || !isActive(newest, wallNow) || isUsedUp(root, newest.folder))
        return none;
      const { files, id: folderId, stats: folderStats } = newest.folder;
      // A recording that another arm holds or waits for still counts: a new arm gets the next one.
      const taken = isTaken(root, newest.folder);
      const recordingIdentity = taken ? undefined : NodeCrypto.randomUUID();
      if (recordingIdentity !== undefined) {
        const { audioMs } = files;
        detectedRecordings.set(recordingIdentity, { root, folderId, folderStats, audioMs });
      }
      return {
        available: true,
        // Both come in one write after the recording. The WAV looks the same before and after it.
        stopped:
          files.kind === "ready" &&
          (files.metadata.rawResult !== null || (files.metadata.duration ?? 0) > 0),
        taken,
        ...(recordingIdentity === undefined ? {} : { recordingIdentity }),
      };
    }).pipe(Effect.withSpan("desktop.superwhisper.detectRecording"));

    const armRecording = Effect.fn("desktop.superwhisper.arm")(
      function* ({ target, modeProfile = "auto", recordingIdentity }: SuperwhisperArmRequest) {
        const key = getSuperwhisperTargetKey(target);
        for (const active of activeArms.values()) {
          if (getSuperwhisperTargetKey(active.status.target) === key) return active.status;
        }

        // Earlier arms take what is theirs first.
        if (activeArms.size > 0) yield* scan;
        const pressedAtMs = nowAwakeMs();
        const status: SuperwhisperArmStatus = {
          armId: NodeCrypto.randomUUID(),
          target,
          state: "armed",
          modeProfile,
          armedAt: nowWallIso(),
          boundFolderId: null,
          boundAt: null,
          modeName: null,
          languageModelName: null,
          deliveryId: null,
          reason: null,
        };
        const setup = { status, cancel: yield* Deferred.make<void>() };
        const seen: SetupEvidence = {
          recording: null,
          directories: defaultRecordingsDirs(homeDir),
        };
        preparing = setup;
        const prepared = yield* dispatch({ type: "arm-updated", arm: status }).pipe(
          Effect.andThen(
            Effect.raceFirst(
              prepareArm(status, recordingIdentity, seen),
              Deferred.await(setup.cancel).pipe(Effect.as(null)),
            ),
          ),
          Effect.timeoutOrElse({
            duration: armStartTimeoutMs,
            orElse: () => Effect.succeed(SETUP_TIMED_OUT),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              preparing = null;
            }),
          ),
        );
        if (setup.status.state === "cancelled" || typeof prepared === "string" || !prepared) {
          const isCancelled = setup.status.state === "cancelled";
          const reason = typeof prepared === "string" ? prepared : ROOT_UNAVAILABLE;
          const known: readonly [Ending, SuperwhisperFailureCode] | undefined = isCancelled
            ? ["cancelled", "cancelled_by_person"]
            : SETUP_ENDINGS[reason];
          const [ending, failureCode] = known ?? [
            "root_unavailable" as const,
            yield* unlessNoAccess(seen.directories, "recordings_folder_unavailable"),
          ];
          const ended: SuperwhisperArmStatus = {
            ...(isCancelled ? setup.status : { ...status, state: "held", reason }),
            failureCode,
          };
          const evidence = recordingEvidence(seen.recording);
          const { armId } = status;
          losses.end(
            { captureId: armId, target, phase: "setup", deliveryId: null, ...evidence },
            failureCode,
          );
          yield* dispatch({ type: "arm-ended", arm: ended });
          yield* logEnding(status, ending, pressedAtMs, failureCode, evidence.hadAudio);
          yield* saveLosses;
          return ended;
        }

        const {
          root,
          modeHints,
          modeHintsVersion,
          passed,
          knownIds,
          beforeImport,
          paused,
          liveFolder,
          isElsewhere,
        } = prepared;
        const arm: Arm = {
          status,
          root,
          rootLost: false,
          exactRecording: recordingIdentity !== undefined,
          modeHints,
          modeHintsVersion,
          startClockMs: pressedAtMs,
          failed: false,
          passed,
          knownIds,
          armedAtMs: Date.parse(status.armedAt),
          armedAwakeMs: pressedAtMs,
          beforeImport,
          paused,
          binding: null,
          retryWait: null,
          handedOver: [],
          notice: null,
        };
        lastFollowMs = pressedAtMs;
        const canBind =
          liveFolder !== undefined && (arm.exactRecording || !isTaken(root, liveFolder));
        activeArms.set(status.armId, arm);
        if (canBind) bind(arm, liveFolder, nowAwakeMs());
        syncWatchers();
        if (arm.binding) {
          yield* dispatch({ type: "arm-updated", arm: arm.status });
        } else {
          if (isElsewhere) yield* tellWaiting(arm, BELONGS_ELSEWHERE);
          requestScan();
        }
        return arm.status;
      },
      (effect) => mutex.withPermit(effect),
    );

    const cancelActive = Effect.fnUntraced(
      function* (armId: string) {
        const arm = activeArms.get(armId);
        if (arm === undefined) return { cancelled: false, arm: null };
        yield* dropAwaited(arm);
        // Without a folder of its own it waited for the paused one, which is cancelled with it.
        if (arm.binding === null && arm.paused) {
          recordConsumedBinding(arm, used(arm.paused), "cancelled");
        }
        yield* finish(arm, "cancelled", "cancelled", "cancelled_by_person");
        return { cancelled: true, arm: arm.status };
      },
      (effect) => mutex.withPermit(effect),
    );

    return DesktopSuperwhisperService.of({
      getStatus: Effect.gen(function* () {
        const root = yield* getRoot;
        return {
          supported: platform === "darwin",
          root,
          activeArms: yield* listActiveArms,
          questionTargets: true,
        };
      }),
      arm: armRecording,
      cancel: Effect.fn("desktop.superwhisper.cancel")(function* ({
        armId,
      }: SuperwhisperCancelRequest) {
        const setup = preparing;
        if (setup?.status.armId !== armId) return yield* cancelActive(armId);
        setup.status = { ...setup.status, state: "cancelled" };
        yield* Deferred.succeed(setup.cancel, undefined);
        return { cancelled: true, arm: setup.status };
      }),
      listActiveArms,
      listPendingDeliveries: readSnapshot(() => [...pendingDeliveries.values()]),
      acknowledgeDelivery: Effect.fn("desktop.superwhisper.acknowledgeDelivery")(
        function* ({ armId, deliveryId }: SuperwhisperAckDeliveryRequest) {
          const arm = activeArms.get(armId);
          if (arm === undefined || pendingDeliveries.get(armId)?.deliveryId !== deliveryId) {
            return { acknowledged: false };
          }
          // Clients show the reason of an arm that expired, but not of one that was delivered.
          yield* arm.notice === null
            ? finish(arm, "delivered", "delivered", null)
            : finish(arm, "expired", "delivered_first_transcript", null, arm.notice);
          return { acknowledged: true };
        },
        (effect) => mutex.withPermit(effect),
      ),
      setRootOverride: Effect.fn("desktop.superwhisper.setRootOverride")(
        function* ({ recordingsDir }: SuperwhisperSetRootOverrideRequest) {
          const override = trimmedString(recordingsDir);
          yield* settings.setSuperwhisperRecordingsDir(override);
          return yield* resolveRoot(override);
        },
        (effect) => mutex.withPermit(effect),
      ),
      detectRecording,
      listLosses: Effect.sync(losses.due),
      forgetLosses: Effect.fn("desktop.superwhisper.forgetLosses")(function* ({ captureIds }) {
        losses.forget(captureIds);
        yield* saveLosses;
      }),
      settleInterrupted: Effect.fn("desktop.superwhisper.settleInterrupted")(function* ({
        armId,
        failureCode,
      }) {
        losses.settleInterrupted(armId, failureCode);
        yield* saveLosses;
      }),
      scanNow,
    });
  },
);

// Effect v4 supplies the layer's scope to Layer.effect, including forked work and finalizers.
export const layer = Layer.effect(
  DesktopSuperwhisperService,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const jarvis = yield* DesktopJarvisStatusService;
    return yield* makeDesktopSuperwhisperService({
      platform: environment.platform,
      homeDir: environment.homeDirectory,
      readAppFolderDirectory: readSuperwhisperAppFolderDirectory,
      stateFilePath: NodePath.join(environment.stateDir, "superwhisper-consumed.json"),
      lossFilePath: NodePath.join(environment.stateDir, "superwhisper-losses.json"),
      appVersion: environment.appVersion,
      autoRetranscribe: jarvis.autoRetranscribe,
    });
  }),
);
