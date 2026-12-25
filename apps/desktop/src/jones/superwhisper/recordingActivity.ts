import type { assessRecording } from "./metaParser.ts";

// Superwhisper creates the folder when recording starts and writes its first file about 15 s later.
const EMPTY_FOLDER_MS = 30_000;
// Time without a write that still counts as transcription; the longest one measured took 57 s.
const TRANSCRIBING_MS = 120_000;
// Nothing shows that Superwhisper keeps writing while it records, so a long recording can look
// idle. This matches the longest capture an arm allows.
const QUIET_RECORDING_MS = 600_000;
const CLOCK_SKEW_MS = 300_000;
// Jarvis imports nothing while an unfinished recording was written to this recently.
const JARVIS_LIVE_MS = 240_000;

export interface RecordingActivity {
  readonly phase: "empty" | "recording" | "transcribing" | "finished";
  readonly createdAtMs: number;
  readonly lastWriteAtMs: number;
  /** An earlier or current capture owns this recording. */
  readonly taken: boolean;
}

export function recordingPhase(
  result: ReturnType<typeof assessRecording>,
): RecordingActivity["phase"] | null {
  if (result.bothMissing) return "empty";
  if (result.hasInvalidRecordingFile || !result.hasRecordingFiles) return null;
  if (result.kind !== "ready") return result.kind === "invalid" ? null : "recording";
  if (result.completion !== null) return "finished";
  return result.metadata.rawResult === null ? "recording" : "transcribing";
}

/** Whether Jarvis would still wait for this recording before importing another one. */
export function delaysImport(
  { phase, lastWriteAtMs }: Pick<RecordingActivity, "phase" | "lastWriteAtMs">,
  nowMs: number,
): boolean {
  return phase !== "finished" && nowMs - lastWriteAtMs < JARVIS_LIVE_MS;
}

/**
 * Whether a recording is running or being transcribed that a new arm could still capture.
 * An abandoned recording looks the same as a quiet one until its window passes or a newer
 * recording writes a file.
 */
export function hasCapturableRecording(
  folders: ReadonlyArray<RecordingActivity>,
  nowMs: number,
): boolean {
  const newestWithFiles = Math.max(
    ...folders.filter(({ phase }) => phase !== "empty").map(({ createdAtMs }) => createdAtMs),
  );
  return folders.some(({ phase, createdAtMs, lastWriteAtMs, taken }) => {
    if (taken || phase === "finished") return false;
    const window =
      phase === "empty"
        ? EMPTY_FOLDER_MS
        : phase === "recording" && createdAtMs >= newestWithFiles
          ? QUIET_RECORDING_MS
          : TRANSCRIBING_MS;
    const age = nowMs - lastWriteAtMs;
    return age >= -CLOCK_SKEW_MS && age <= window;
  });
}
