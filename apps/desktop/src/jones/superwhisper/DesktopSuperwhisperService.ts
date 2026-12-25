// oxlint-disable effecttsgo/node-builtin-import -- Native watchers and recording identities require Node filesystem metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  getSuperwhisperTargetKey,
  type SuperwhisperAckDeliveryRequest,
  type SuperwhisperAckDeliveryResult,
  type SuperwhisperArmRequest,
  type SuperwhisperArmStatus,
  type SuperwhisperCancelRequest,
  type SuperwhisperCancelResult,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperRecordingCheck,
  type SuperwhisperRootResolution,
  type SuperwhisperSetRootOverrideRequest,
  type SuperwhisperStatus,
} from "@t3tools/contracts/jones/superwhisper";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import {
  DesktopJarvisStatusService,
  type JarvisAutoRetranscribe,
} from "../jarvis/DesktopJarvisStatusService.ts";
import { loadConsumedLedger } from "./consumedLedger.ts";
import {
  assessRecording,
  readPathStats,
  readRecordingFiles,
  sameFile,
  trimmedString,
} from "./metaParser.ts";
import {
  delaysImport,
  hasCapturableRecording,
  recordingPhase,
  type RecordingActivity,
} from "./recordingActivity.ts";
import { recordingTimeline } from "./recordingTimeline.ts";
import {
  findRetry,
  isImportedRecording,
  LONG_RECORDING_MS,
  type RetryCandidate,
  type RetrySource,
} from "./retranscription.ts";
import { readSuperwhisperModeHints, resolveSuperwhisperRoot } from "./rootResolver.ts";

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
    readonly scanNow: Effect.Effect<void>;
  }
>()("@t3tools/desktop/jones/superwhisper/DesktopSuperwhisperService") {}

interface ServiceOptions {
  readonly platform: string;
  readonly homeDir: string;
  readonly stateFilePath?: string;
  readonly nowMonotonicMs?: () => number;
  readonly nowWallIso?: () => string;
  readonly pollIntervalMs?: number;
  readonly stabilityMs?: number;
  readonly armStartTimeoutMs?: number;
  readonly boundStallTimeoutMs?: number;
  readonly boundHardTimeoutMs?: number;
  readonly recentIncompleteWindowMs?: number;
  readonly baselineLookbackMs?: number;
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
interface RecordingFolder {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly files: Awaited<ReturnType<typeof readRecordingFiles>>;
}
interface BaselineFolder {
  readonly kind: "incomplete";
  readonly stats: NodeFS.Stats;
  readonly wavFingerprint: string;
  readonly metaSha256: string | null;
}
type BaselineEntry = BaselineFolder | { readonly kind: "unresolved" } | null;
interface Binding {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly boundAtMs: number;
  hasObservedRecordingFiles: boolean;
  lastProgressAtMs: number;
  lastMetaSha256: string | null;
  lastWavFingerprint: string;
  stability: { readonly fingerprint: string; readonly sinceMs: number } | null;
}
interface RecentFolder extends Omit<RecordingActivity, "taken">, RetryCandidate {
  readonly key: string;
  readonly stats: NodeFS.Stats;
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
  lastExpectedAtMs: number;
  idleSinceMs: number | null;
  /** Finished folders are not read again. */
  readonly finishedFolders: Map<string, RecentFolder>;
  retry: Binding | null;
}
interface Arm {
  status: SuperwhisperArmStatus;
  readonly root: RecordingRoot;
  readonly modeHints: ReadonlyMap<string, boolean>;
  /** When the start timeout began. Null while an earlier capture is unfinished. */
  startClockMs: number | null;
  readonly baseline: Map<string, BaselineEntry>;
  binding: Binding | null;
  retryWait: RetryWait | null;
}

const ROOT_UNAVAILABLE = "The Superwhisper recordings folder became unavailable.";
const FOLDER_CLOCK_SKEW_MS = 300_000;

function folderTimestampMs(id: string): number | null {
  if (/^\d{10}$/.test(id)) return Number(id) * 1_000;
  if (/^\d{13}$/.test(id)) return Number(id);
  return null;
}

function isArchivedFolder(id: string, cutoffMs: number): boolean {
  const timestamp = folderTimestampMs(id);
  return timestamp !== null && timestamp < cutoffMs - FOLDER_CLOCK_SKEW_MS;
}

function folderKey(stats: NodeFS.Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

function wavFingerprint(wavStats: RecordingFolder["files"]["wavStats"]): string {
  return `${wavStats?.size ?? -1}|${wavStats?.mtimeMs ?? -1}|${wavStats?.ino ?? -1}`;
}

function snapshotFolder({ stats, files }: RecordingFolder): BaselineFolder {
  return {
    kind: "incomplete",
    stats,
    wavFingerprint: wavFingerprint(files.wavStats),
    metaSha256: files.metaSha256,
  };
}

function classifyBaseline(
  folder: RecordingFolder,
  status: SuperwhisperArmStatus,
  modeHints: Arm["modeHints"],
): BaselineEntry | "post-arm" {
  const result = assessRecording(folder.files, { modeProfile: status.modeProfile, modeHints });
  if (result.kind === "transient") return { kind: "unresolved" };
  if (result.kind === "invalid") return null;
  if (result.kind !== "ready" || result.completion === null) return snapshotFolder(folder);
  // A complete transcript may predate a failed baseline read. Only a verified
  // write after the arm's wall-clock millisecond can make it eligible.
  return result.metaMtimeMs !== null && Math.floor(result.metaMtimeMs) > Date.parse(status.armedAt)
    ? "post-arm"
    : null;
}

function oldestFirst(left: RecordingFolder, right: RecordingFolder) {
  return left.stats.birthtimeMs - right.stats.birthtimeMs || left.id.localeCompare(right.id);
}

function progressedFrom(files: RecordingFolder["files"], baseline: BaselineFolder): boolean {
  // Scribe can finish transcription after the only WAV write. A disappearance
  // or a failed read of either file by itself is not evidence of progress.
  return (
    (files.wavStats !== null && wavFingerprint(files.wavStats) !== baseline.wavFingerprint) ||
    (files.metaSha256 !== null && files.metaSha256 !== baseline.metaSha256)
  );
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

type FolderObservation =
  | { readonly kind: "ready"; readonly folder: RecordingFolder }
  | { readonly kind: "missing" | "invalid" | "transient" | "old" | "post-arm" };

async function observeFolder(
  root: RecordingRoot,
  id: string,
  options?: {
    readonly boundTo?: NodeFS.Stats;
    readonly newFolder?: boolean;
    readonly provisional?: boolean;
    readonly baselineWindow?: { readonly started: number; readonly cutoff: number };
  },
): Promise<FolderObservation> {
  const rootState = await readDirectory(root);
  if (rootState !== "ready") return { kind: rootState };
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
  if (options?.baselineWindow) {
    const { birthtimeMs, mtimeMs } = before.stats;
    if (Math.floor(birthtimeMs) > options.baselineWindow.started) return { kind: "post-arm" };
    if (Math.max(birthtimeMs, mtimeMs) < options.baselineWindow.cutoff) return { kind: "old" };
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
  if (finalRootState !== "ready") return { kind: finalRootState };
  return { kind: "ready", folder: { id, stats: before.stats, files } };
}

function newBinding(
  { id, stats }: { readonly id: string; readonly stats: NodeFS.Stats },
  now: number,
): Binding {
  return {
    id,
    stats,
    boundAtMs: now,
    hasObservedRecordingFiles: false,
    lastProgressAtMs: now,
    lastMetaSha256: null,
    lastWavFingerprint: wavFingerprint(null),
    stability: null,
  };
}

function trackProgress(binding: Binding, files: RecordingFolder["files"], now: number) {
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

function canScan(arm: Arm): boolean {
  return arm.status.state !== "delivering";
}

function waitingForRecording(arm: Arm): boolean {
  return !arm.binding?.hasObservedRecordingFiles;
}

function sameRoot(left: Arm["root"], right: Arm["root"]): boolean {
  return sameFile(left.stats, right.stats);
}

export const makeDesktopSuperwhisperService = Effect.fn("DesktopSuperwhisperService.make")(
  function* ({
    platform,
    homeDir,
    stateFilePath,
    nowMonotonicMs = () => performance.now(),
    nowWallIso = () => DateTime.formatIso(DateTime.nowUnsafe()),
    pollIntervalMs = 250,
    stabilityMs = 500,
    armStartTimeoutMs = 120_000,
    boundStallTimeoutMs = 120_000,
    boundHardTimeoutMs = 600_000,
    recentIncompleteWindowMs = 20_000,
    baselineLookbackMs = 3_600_000,
    autoRetranscribe = Effect.succeed("off"),
    // The slowest import measured started within 42 s; counted only while Superwhisper is idle.
    retryStartGraceMs = 60_000,
    // One missed Jarvis status must not end the wait.
    retryOffConfirmMs = 2_000,
    // Covers one more full-length recording (10 min), its transcription and the retry's own.
    // Jarvis can wait 2 h, which is too long to hold back a message that is ready.
    retryTotalTimeoutMs = 1_200_000,
    watcherFactory = startWatcher,
  }: ServiceOptions) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const window = yield* DesktopWindow.DesktopWindow;
    const consumedLedger = yield* Effect.promise(() => loadConsumedLedger(stateFilePath));
    const mutex = yield* Semaphore.make(1);
    const scanRequests = yield* Queue.sliding<void>(1);
    const activeArms = new Map<string, Arm>();
    const claimedFolders = new Map<string, Binding>();
    const pendingDeliveries = new Map<string, SuperwhisperDeliveryPayload>();
    const deliveredKeys = new Set<string>();
    const watchers = new Map<string, { close(): void } | null>();
    let timer: ReturnType<typeof setInterval> | undefined;

    const requestScan = () => {
      Queue.offerUnsafe(scanRequests, undefined);
    };
    const dispatch = window.dispatchSuperwhisperEvent;

    const syncWatchers = () => {
      const desired = new Set([...activeArms.values()].filter(canScan).map((arm) => arm.root.dir));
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
        timer = setInterval(requestScan, pollIntervalMs);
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
          waiting.baseline.set(folderId, null);
        }
      }
    }

    function recordConsumedBinding(
      arm: Arm,
      binding: Binding,
      outcome: "delivered" | "cancelled" | "held" | "expired",
      metaSha256: string | null = binding.lastMetaSha256,
    ) {
      consumedLedger.record({
        rootDir: arm.root.dir,
        folderId: binding.id,
        folderKey: folderKey(binding.stats),
        metaSha256,
        consumedAt: nowWallIso(),
        outcome,
      });
    }

    /** Whether a capture that started before `arm` still needs Superwhisper. */
    function hasEarlierCapture(root: RecordingRoot, arm?: Arm): boolean {
      for (const other of activeArms.values()) {
        if (other === arm) return false;
        if (canScan(other) && sameRoot(other.root, root)) return true;
      }
      return false;
    }

    function startExpired(arm: Arm): boolean {
      if (!waitingForRecording(arm)) return false;
      if (arm.startClockMs === null) {
        if (hasEarlierCapture(arm.root, arm)) return false;
        arm.startClockMs = nowMonotonicMs();
      }
      return nowMonotonicMs() - arm.startClockMs >= armStartTimeoutMs;
    }

    const finish = Effect.fn("desktop.superwhisper.finish")(function (
      arm: Arm,
      state: "held" | "expired" | "cancelled" | "delivered",
      reason: string | null = null,
    ) {
      const { armId, boundFolderId, deliveryId } = arm.status;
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
        if (state !== "delivered") excludeFolderFromWaitingArms(arm, arm.binding.id);
        claimedFolders.delete(folderKey(arm.binding.stats));
      }
      if (deliveryId !== null) deliveredKeys.delete(`${armId}:${boundFolderId}:${deliveryId}`);
      arm.status = { ...arm.status, state, reason };
      syncWatchers();
      return dispatch({ type: "arm-ended", arm: arm.status });
    });

    const expireStart = (arm: Arm) =>
      finish(arm, "expired", "No Superwhisper recording started before the arm timed out.");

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
      // Neither transcription of a retried recording can be sent again.
      if (arm.retryWait?.retry) recordConsumedBinding(arm, arm.retryWait.retry, "delivered");
      recordConsumedBinding(arm, binding, "delivered");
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

    const readRecentFolders = Effect.fnUntraced(function* (
      root: RecordingRoot,
      modeHints: Arm["modeHints"],
      finishedFolders = new Map<string, RecentFolder>(),
    ) {
      const ids = yield* Effect.promise(() => listFolders(root));
      if (ids === null) return null;
      const cutoff = Date.parse(nowWallIso()) - baselineLookbackMs;
      const folders: RecentFolder[] = [];
      yield* Effect.forEach(
        ids.filter((id) => !isArchivedFolder(id, cutoff)),
        Effect.fnUntraced(function* (id: string) {
          const known = finishedFolders.get(id);
          if (known) {
            folders.push(known);
            return;
          }
          const observed = yield* Effect.promise(() =>
            observeFolder(root, id, {
              newFolder: true,
              baselineWindow: { started: Infinity, cutoff },
            }),
          );
          if (observed.kind !== "ready") return;
          const { files, stats } = observed.folder;
          const phase = recordingPhase(assessRecording(files, { modeProfile: "auto", modeHints }));
          if (phase === null) return;
          const createdAtMs = stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs;
          const folder: RecentFolder = {
            id,
            key: folderKey(stats),
            stats,
            phase,
            createdAtMs,
            lastWriteAtMs: Math.max(
              createdAtMs,
              files.wavStats?.mtimeMs ?? 0,
              files.metaMtimeMs ?? 0,
            ),
            imported: isImportedRecording(observed.folder),
            audioMs: files.audioMs,
            finishedAtMs: phase === "finished" ? files.metaMtimeMs : null,
          };
          folders.push(folder);
          if (phase === "finished") finishedFolders.set(id, folder);
        }),
        { concurrency: 8, discard: true },
      );
      return folders;
    });

    /** Holds a long recording's finished transcript until its second transcription replaces it. */
    const scanRetry = Effect.fnUntraced(function* (arm: Arm, binding: Binding, wait: RetryWait) {
      const now = nowMonotonicMs();
      const sendFirst = deliver(arm, binding, wait.first);
      if (now - wait.sinceMs >= retryTotalTimeoutMs) return yield* sendFirst;

      const folders =
        (yield* readRecentFolders(arm.root, arm.modeHints, wait.finishedFolders)) ?? [];
      const match = findRetry(wait.source, folders);
      if (match === "ambiguous") return yield* sendFirst;
      if (match !== null && match.id !== wait.retry?.id) wait.retry = newBinding(match, now);
      // Its length can stop matching while Superwhisper is still copying the audio.
      if (match === null && folders.some(({ id }) => id === wait.retry?.id)) wait.retry = null;

      const { retry } = wait;
      if (retry === null) {
        const jarvis = yield* autoRetranscribe;
        if (jarvis !== "off") wait.lastExpectedAtMs = now;
        else if (now - wait.lastExpectedAtMs >= retryOffConfirmMs) return yield* sendFirst;
        const wallNow = Date.parse(nowWallIso());
        if (jarvis === "busy" || folders.some((folder) => delaysImport(folder, wallNow))) {
          wait.idleSinceMs = null;
          return;
        }
        wait.idleSinceMs ??= now;
        if (now - wait.idleSinceMs >= retryStartGraceMs) return yield* sendFirst;
        return;
      }

      const observed = yield* Effect.promise(() =>
        observeFolder(arm.root, retry.id, { boundTo: retry.stats }),
      );
      if (observed.kind === "missing" || observed.kind === "invalid") return yield* sendFirst;
      if (observed.kind === "ready") {
        const { files } = observed.folder;
        trackProgress(retry, files, now);
        const { modeProfile } = arm.status;
        const result = assessRecording(files, { modeProfile, modeHints: arm.modeHints });
        const second = finishedRecording(retry.id, result, wait.spoken);
        if (second !== null) {
          if (!isStable(retry, second.metaSha256, now)) return;
          return yield* deliver(arm, binding, second.payload.text === "" ? wait.first : second);
        }
      }
      retry.stability = null;
      if (now - retry.lastProgressAtMs >= boundStallTimeoutMs) return yield* sendFirst;
    });

    /** Puts an arm back in line after its folder turned out not to be a live recording. */
    const releaseBinding = Effect.fnUntraced(function* (arm: Arm, binding: Binding) {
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
      };
      yield* dispatch({ type: "arm-updated", arm: arm.status });
      return "search" as const;
    });

    function commitBinding(arm: Arm, binding: Binding) {
      binding.hasObservedRecordingFiles = true;
      excludeFolderFromWaitingArms(arm, binding.id);
    }

    function bind(arm: Arm, folder: RecordingFolder, now: number) {
      if (arm.binding !== null) {
        claimedFolders.delete(folderKey(arm.binding.stats));
        arm.baseline.set(arm.binding.id, null);
      }
      arm.binding = newBinding(folder, now);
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
      };
    }

    const scanBound = Effect.fnUntraced(function* (arm: Arm, binding: Binding) {
      const observed = yield* Effect.promise(() =>
        observeFolder(arm.root, binding.id, {
          boundTo: binding.stats,
          provisional: !binding.hasObservedRecordingFiles,
        }),
      );
      const now = nowMonotonicMs();
      if (observed.kind === "missing" && !binding.hasObservedRecordingFiles) {
        return yield* releaseBinding(arm, binding);
      }
      if (observed.kind === "missing" || observed.kind === "invalid") {
        return yield* finish(
          arm,
          "held",
          "The bound Superwhisper recording folder disappeared or changed.",
        );
      }

      const previousStatus = arm.status;
      if (observed.kind === "ready") {
        const { files, stats } = observed.folder;
        if (isImportedRecording(observed.folder)) {
          arm.baseline.set(binding.id, null);
          return yield* releaseBinding(arm, binding);
        }
        if (!binding.hasObservedRecordingFiles && files.hasRecordingFiles) {
          commitBinding(arm, binding);
        } else if (!binding.hasObservedRecordingFiles && files.hasInvalidRecordingFile) {
          return yield* finish(
            arm,
            "held",
            "The bound Superwhisper recording folder disappeared or changed.",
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
              if (
                audioMs === null ||
                audioMs <= LONG_RECORDING_MS ||
                metaMtimeMs === null ||
                first.payload.text === ""
              ) {
                return yield* deliver(arm, binding, first);
              }
              arm.retryWait = {
                first,
                source: { id: binding.id, audioMs, finishedAtMs: metaMtimeMs },
                spoken,
                sinceMs: now,
                lastExpectedAtMs: now,
                idleSinceMs: null,
                finishedFolders: new Map(),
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
      if (binding.hasObservedRecordingFiles && !wasFinished) {
        if (now - binding.boundAtMs >= boundHardTimeoutMs) {
          return yield* finish(
            arm,
            "expired",
            "The Superwhisper recording reached the maximum capture time.",
          );
        }
        if (now - binding.lastProgressAtMs >= boundStallTimeoutMs) {
          return yield* finish(
            arm,
            "expired",
            "The bound Superwhisper recording stopped making progress.",
          );
        }
      }
      if (arm.status.state !== "bound") arm.status = { ...arm.status, state: "bound" };
      if (arm.status !== previousStatus) yield* dispatch({ type: "arm-updated", arm: arm.status });
      if (observed.kind === "ready" && !binding.hasObservedRecordingFiles) return "search" as const;
    });

    const scanNow = mutex
      .withPermit(
        Effect.gen(function* () {
          const foldersByRoot = new Map<string, string[] | null>();
          const rootsWithWaitingArm = new Set<string>();
          // Map iteration is insertion ordered. Concurrent arm calls take the same mutex.
          for (const arm of activeArms.values()) {
            if (!canScan(arm)) continue;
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
            if (!ids) {
              noteWaiting();
              continue;
            }
            const newFoldersWithFiles: RecordingFolder[] = [];
            const newEmptyFolders: RecordingFolder[] = [];
            const progressedFolders: RecordingFolder[] = [];
            for (const id of ids) {
              if (id === arm.binding?.id) continue;
              const baseline = arm.baseline.get(id);
              if (baseline === null) continue;
              if (consumedLedger.isFolderIdConsumed(arm.root.dir, id)) {
                arm.baseline.set(id, null);
                continue;
              }
              const observed = yield* Effect.promise(() =>
                observeFolder(
                  arm.root,
                  id,
                  baseline?.kind === "incomplete"
                    ? { boundTo: baseline.stats }
                    : { newFolder: baseline === undefined },
                ),
              );
              if (observed.kind !== "ready") {
                if (baseline?.kind === "unresolved" && observed.kind !== "transient") {
                  arm.baseline.set(id, null);
                }
                continue;
              }
              const { folder } = observed;
              if (isImportedRecording(folder)) {
                arm.baseline.set(id, null);
                continue;
              }
              const candidateKey = folderKey(folder.stats);
              if (consumedLedger.isConsumed(arm.root.dir, id, candidateKey)) {
                arm.baseline.set(id, null);
                continue;
              }
              const claim = claimedFolders.get(candidateKey);
              if (claim) {
                if (claim.hasObservedRecordingFiles) arm.baseline.set(id, null);
                continue;
              }
              if (baseline?.kind === "unresolved") {
                const entry = classifyBaseline(folder, arm.status, arm.modeHints);
                if (entry === "post-arm") newFoldersWithFiles.push(folder);
                else arm.baseline.set(id, entry);
              } else if (baseline === undefined) {
                if (folder.files.hasRecordingFiles) newFoldersWithFiles.push(folder);
                else if (arm.binding === null && folder.files.bothMissing)
                  newEmptyFolders.push(folder);
              } else if (progressedFrom(folder.files, baseline)) {
                progressedFolders.push(folder);
              }
            }
            if (startExpired(arm)) {
              yield* expireStart(arm);
              continue;
            }
            // If two recordings advanced together, require fresh evidence next scan.
            if (progressedFolders.length > 1) {
              for (const candidate of progressedFolders) {
                arm.baseline.set(candidate.id, snapshotFolder(candidate));
              }
            }
            const folder =
              newFoldersWithFiles.sort(oldestFirst)[0] ??
              (progressedFolders.length === 1 ? progressedFolders[0] : undefined) ??
              (progressedFolders.length === 0 ? newEmptyFolders.sort(oldestFirst)[0] : undefined);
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
              bind(arm, folder, nowMonotonicMs());
              yield* dispatch({ type: "arm-updated", arm: arm.status });
            }
            noteWaiting();
          }
        }),
      )
      .pipe(Effect.withSpan("desktop.superwhisper.scan"));

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeArms.clear();
        claimedFolders.clear();
        pendingDeliveries.clear();
        deliveredKeys.clear();
        syncWatchers();
      }).pipe(Effect.andThen(Effect.promise(() => consumedLedger.flush()))),
    );
    yield* Effect.forever(Queue.take(scanRequests).pipe(Effect.andThen(scanNow))).pipe(
      Effect.forkScoped,
    );

    const resolveRoot = (overrideDir?: string | null) =>
      Effect.promise(() =>
        resolveSuperwhisperRoot({ platform, homeDir, overrideDir: overrideDir ?? null }),
      );
    const getRoot = settings.get.pipe(
      Effect.flatMap((value) => resolveRoot(value.superwhisperRecordingsDir)),
    );
    const listActiveArms = mutex.withPermit(
      Effect.sync(() => [...activeArms.values()].map((arm) => arm.status)),
    );

    // Only the mutex owner can prepare an arm. Cancellation must be able to
    // interrupt the read-only baseline without waiting for that same permit.
    let preparing: {
      status: SuperwhisperArmStatus;
      cancel: Deferred.Deferred<void>;
    } | null = null;

    const prepareArm = Effect.fnUntraced(function* (status: SuperwhisperArmStatus) {
      const resolution = yield* getRoot;
      if (resolution.recordingsDir === null) return resolution.message ?? ROOT_UNAVAILABLE;
      const dir = NodePath.resolve(resolution.recordingsDir);
      const stats = yield* Effect.promise(() => readPathStats(dir));
      if (stats.kind !== "ready" || !stats.stats.isDirectory()) return ROOT_UNAVAILABLE;
      const root = { dir, stats: stats.stats };
      const ids = yield* Effect.promise(() => listFolders(root));
      if (ids === null) return ROOT_UNAVAILABLE;
      const modeHints = yield* Effect.promise(() => readSuperwhisperModeHints(dir));
      const baseline = new Map<string, BaselineEntry>();
      const liveFolders: RecordingFolder[] = [];
      const started = Date.parse(status.armedAt);
      const baselineWindow = { started, cutoff: started - baselineLookbackMs };
      const candidates: Array<{ id: string; timestamp: number }> = [];
      for (const id of ids) {
        if (consumedLedger.isFolderIdConsumed(root.dir, id)) {
          baseline.set(id, null);
          continue;
        }
        if (isArchivedFolder(id, baselineWindow.cutoff)) baseline.set(id, null);
        else candidates.push({ id, timestamp: folderTimestampMs(id) ?? 0 });
      }
      candidates.sort(
        (left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id),
      );
      let hasPostArmFolder = false;
      const inspect = Effect.fnUntraced(function* ({ id }: { id: string }) {
        const observed = yield* Effect.promise(() => observeFolder(root, id, { baselineWindow }));
        if (observed.kind === "post-arm") {
          hasPostArmFolder = true;
          return;
        }
        if (observed.kind === "transient") {
          baseline.set(id, { kind: "unresolved" });
          return;
        }
        if (
          observed.kind !== "ready" ||
          isImportedRecording(observed.folder) ||
          consumedLedger.isConsumed(root.dir, id, folderKey(observed.folder.stats)) ||
          claimedFolders.get(folderKey(observed.folder.stats))?.hasObservedRecordingFiles
        ) {
          baseline.set(id, null);
          return;
        }
        const { folder } = observed;
        const entry = classifyBaseline(folder, status, modeHints);
        if (entry === "post-arm") {
          hasPostArmFolder = true;
          return;
        }
        baseline.set(id, entry);
        if (entry?.kind !== "incomplete" || !folder.files.hasRecordingFiles) return;
        const { birthtimeMs, mtimeMs } = folder.stats;
        const age = started - Math.floor(birthtimeMs > 0 ? birthtimeMs : mtimeMs);
        if (age >= 0 && age <= recentIncompleteWindowMs) {
          liveFolders.push(folder);
        }
      });
      yield* Effect.forEach(candidates, inspect, { concurrency: 8, discard: true });
      if ((yield* Effect.promise(() => readDirectory(root))) !== "ready") return ROOT_UNAVAILABLE;
      return {
        root,
        modeHints,
        baseline,
        liveFolder: !hasPostArmFolder && liveFolders.length === 1 ? liveFolders[0] : undefined,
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
      const modeHints = yield* Effect.promise(() => readSuperwhisperModeHints(dir));
      const folders = yield* readRecentFolders(root, modeHints);
      if (folders === null) return none;
      // A waiting arm takes the recording first, so another arm could only catch a later one.
      if (preparing !== null || [...activeArms.values()].some(waitingForRecording)) return none;
      return {
        available: hasCapturableRecording(
          folders.map((folder) => ({
            ...folder,
            taken:
              folder.imported ||
              claimedFolders.has(folder.key) ||
              consumedLedger.isConsumed(dir, folder.id, folder.key),
          })),
          Date.parse(nowWallIso()),
        ),
      };
    }).pipe(Effect.withSpan("desktop.superwhisper.detectRecording"));

    const armRecording = Effect.fn("desktop.superwhisper.arm")(
      function* ({ target, modeProfile = "auto" }: SuperwhisperArmRequest) {
        const key = getSuperwhisperTargetKey(target);
        for (const active of activeArms.values()) {
          if (getSuperwhisperTargetKey(active.status.target) === key) return active.status;
        }

        const pressedAtMs = nowMonotonicMs();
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
        preparing = setup;
        const prepared = yield* dispatch({ type: "arm-updated", arm: status }).pipe(
          Effect.andThen(
            Effect.raceFirst(
              prepareArm(status),
              Deferred.await(setup.cancel).pipe(Effect.as(null)),
            ),
          ),
          Effect.timeoutOrElse({
            duration: armStartTimeoutMs,
            orElse: () =>
              Effect.succeed(
                "Superwhisper setup timed out. Check the recordings folder and try again.",
              ),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              preparing = null;
            }),
          ),
        );
        if (setup.status.state === "cancelled" || typeof prepared === "string" || !prepared) {
          const ended: SuperwhisperArmStatus =
            setup.status.state === "cancelled"
              ? setup.status
              : {
                  ...status,
                  state: "held",
                  reason: typeof prepared === "string" ? prepared : ROOT_UNAVAILABLE,
                };
          yield* dispatch({ type: "arm-ended", arm: ended });
          return ended;
        }

        const { root, modeHints, baseline, liveFolder } = prepared;
        const arm: Arm = {
          status,
          root,
          modeHints,
          startClockMs: hasEarlierCapture(root) ? null : pressedAtMs,
          baseline,
          binding: null,
          retryWait: null,
        };
        const earlierWaiting = [...activeArms.values()].some(
          (other) => waitingForRecording(other) && sameRoot(other.root, root),
        );
        activeArms.set(status.armId, arm);
        if (liveFolder && !earlierWaiting) bind(arm, liveFolder, nowMonotonicMs());
        syncWatchers();
        if (arm.binding) yield* dispatch({ type: "arm-updated", arm: arm.status });
        else requestScan();
        return arm.status;
      },
      (effect) => mutex.withPermit(effect),
    );

    const cancelActive = Effect.fnUntraced(
      function* (armId: string) {
        const arm = activeArms.get(armId);
        if (arm === undefined) return { cancelled: false, arm: null };
        yield* finish(arm, "cancelled");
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
      listPendingDeliveries: mutex.withPermit(Effect.sync(() => [...pendingDeliveries.values()])),
      acknowledgeDelivery: Effect.fn("desktop.superwhisper.acknowledgeDelivery")(
        function* ({ armId, deliveryId }: SuperwhisperAckDeliveryRequest) {
          const arm = activeArms.get(armId);
          if (arm === undefined || pendingDeliveries.get(armId)?.deliveryId !== deliveryId) {
            return { acknowledged: false };
          }
          yield* finish(arm, "delivered");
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
      stateFilePath: NodePath.join(environment.stateDir, "superwhisper-consumed.json"),
      autoRetranscribe: jarvis.autoRetranscribe,
    });
  }),
);
