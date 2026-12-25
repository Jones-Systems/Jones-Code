import type { assessRecording } from "./metaParser.ts";

// Superwhisper creates the folder when recording starts and writes its first file about 15 s later.
const EMPTY_FOLDER_MS = 30_000;
// The longest transcription measured took 57 s, for a recording of up to 10 minutes.
const TRANSCRIBING_MS = 120_000;
const TRANSCRIBING_SHARE = TRANSCRIBING_MS / 600_000;
// Nothing shows that Superwhisper keeps writing while it records or is paused, so a live recording
// can look idle.
const QUIET_RECORDING_MS = 600_000;
const CLOCK_SKEW_MS = 300_000;
// Jarvis's own limits, from `superwhisper_activity.py`.
const JARVIS_LIVE_MS = 240_000;
const JARVIS_PROCESSING_MS = 120_000;

type Assessment = ReturnType<typeof assessRecording>;

export interface RecordingActivity {
  readonly phase: "empty" | "recording" | "transcribing" | "finished";
  readonly createdAtMs: number;
  readonly lastWriteAtMs: number;
  readonly audioMs: number | null;
}

export function recordingPhase(result: Assessment): RecordingActivity["phase"] | null {
  if (result.bothMissing) return "empty";
  if (result.hasInvalidRecordingFile || !result.hasRecordingFiles) return null;
  if (result.kind === "invalid") return null;
  if (result.kind === "ready") {
    if (result.completion !== null) return "finished";
    if (result.metadata.rawResult !== null) return "transcribing";
  }
  return result.audioState === "closed" ? "transcribing" : "recording";
}

/** How long an unfinished recording may go without a write before it counts as abandoned. */
export function quietLimitMs({
  phase,
  audioMs,
}: Pick<RecordingActivity, "phase" | "audioMs">): number {
  return phase === "recording"
    ? QUIET_RECORDING_MS
    : Math.max(TRANSCRIBING_MS, (audioMs ?? 0) * TRANSCRIBING_SHARE);
}

/** Until when Jarvis holds back every import because of this recording, as it decides it. */
export function delaysImportUntilMs(result: Assessment, folderMtimeMs: number): number {
  if (result.wavStats === null) return folderMtimeMs + JARVIS_LIVE_MS;
  if (result.audioState !== "closed") return result.wavStats.mtimeMs + JARVIS_LIVE_MS;
  if (result.kind === "ready") {
    const { formatted, llmResult, result: text, rawResult } = result.metadata;
    if (formatted ? llmResult : (llmResult ?? text ?? rawResult)) return 0;
  }
  return result.wavStats.mtimeMs + JARVIS_PROCESSING_MS;
}

/**
 * The recordings that are running or being transcribed. An abandoned recording looks the same as a
 * quiet one until its window passes or a newer recording writes a file.
 */
export function unfinishedRecordings<Folder extends RecordingActivity>(
  folders: ReadonlyArray<Folder>,
  nowMs: number,
): Folder[] {
  const newestWithFiles = Math.max(
    ...folders.filter(({ phase }) => phase !== "empty").map(({ createdAtMs }) => createdAtMs),
  );
  return folders.filter((folder) => {
    const { phase, createdAtMs, lastWriteAtMs, audioMs } = folder;
    if (phase === "finished") return false;
    const window =
      phase === "empty"
        ? EMPTY_FOLDER_MS
        : phase === "recording" && createdAtMs < newestWithFiles
          ? TRANSCRIBING_MS
          : quietLimitMs({ phase, audioMs });
    const age = nowMs - lastWriteAtMs;
    return age >= -CLOCK_SKEW_MS && age <= window;
  });
}

/**
 * The recording a new arm takes at once. Recordings finish in the order they were made, so one that
 * is already being transcribed goes before one still running. Null when only a later write can tell
 * which recording is live.
 */
export function firstToFinish<Folder extends RecordingActivity>(
  unfinished: ReadonlyArray<Folder>,
): Folder | null {
  const started = unfinished
    .filter(({ phase }) => phase !== "empty")
    .sort((left, right) => left.createdAtMs - right.createdAtMs);
  return (
    started.find(({ phase }) => phase === "transcribing") ??
    (started.length === 1 ? started[0]! : null)
  );
}
