import type { assessRecording } from "./metaParser.ts";

// Superwhisper creates the folder when recording starts and writes its first files about 16 s later,
// never later than 17.7 s in 22,064 recordings. An older empty folder is left behind, or paused.
export const EMPTY_FOLDER_MS = 20_000;
// While it records it writes at least every 18 s. After that only transcription is left; the longest
// one measured took 57 s, for a recording of up to 10 minutes.
const QUIET_MS = 120_000;
const QUIET_SHARE = QUIET_MS / 600_000;
const CLOCK_SKEW_MS = 300_000;
// Jarvis's own limits, from `superwhisper_activity.py`.
const JARVIS_NO_AUDIO_MS = 240_000;
const JARVIS_PROCESSING_MS = 120_000;

type Assessment = ReturnType<typeof assessRecording>;

export interface RecordingActivity {
  /** Recording and transcribing look the same: both have files and no finished transcript. */
  readonly phase: "empty" | "unfinished" | "finished";
  readonly createdAtMs: number;
  readonly lastWriteAtMs: number;
  readonly audioMs: number | null;
}

export function recordingPhase(result: Assessment): RecordingActivity["phase"] | null {
  if (result.bothMissing) return "empty";
  if (result.hasInvalidRecordingFile || !result.hasRecordingFiles) return null;
  if (result.kind === "ready" && result.completion !== null) return "finished";
  return result.kind === "invalid" ? null : "unfinished";
}

/** How long an unfinished recording may go without a write before it counts as abandoned. */
export function quietLimitMs(audioMs: number | null): number {
  return Math.max(QUIET_MS, (audioMs ?? 0) * QUIET_SHARE);
}

/** Until when Jarvis holds back every import because of this recording, or 0 once it is done. */
export function delaysImportUntilMs(result: Assessment, folderMtimeMs: number): number {
  if (result.wavStats === null) return folderMtimeMs + JARVIS_NO_AUDIO_MS;
  if (result.kind === "ready") {
    const { formatted, llmResult, result: text, rawResult } = result.metadata;
    if (formatted ? llmResult : (llmResult ?? text ?? rawResult)) return 0;
  }
  return result.wavStats.mtimeMs + JARVIS_PROCESSING_MS;
}

/**
 * The recording that a new capture is meant for: the newest one, while it is running or being
 * transcribed. Superwhisper records one at a time, so an older one no longer counts. It can leave an
 * empty folder behind, so an empty one only counts at first.
 */
export function newestRecording<Folder extends RecordingActivity>(
  folders: ReadonlyArray<Folder>,
  nowMs: number,
): Folder | null {
  let newest: Folder | null = null;
  for (const folder of folders) {
    const isStray = folder.phase === "empty" && !isActive(folder, nowMs);
    if (!isStray && folder.createdAtMs > (newest?.createdAtMs ?? -Infinity)) newest = folder;
  }
  return newest;
}

/** Whether it was written recently enough to still be running or being transcribed. */
export function isActive(folder: RecordingActivity, nowMs: number): boolean {
  const { phase, lastWriteAtMs, audioMs } = folder;
  const ageMs = nowMs - lastWriteAtMs;
  const limitMs = phase === "empty" ? EMPTY_FOLDER_MS : quietLimitMs(audioMs);
  return phase !== "finished" && ageMs >= -CLOCK_SKEW_MS && ageMs <= limitMs;
}
