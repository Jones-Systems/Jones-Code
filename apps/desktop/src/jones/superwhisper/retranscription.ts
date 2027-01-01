import type { WavStats } from "./metaParser.ts";

// Jarvis hands recordings longer than this to Superwhisper a second time, as a new recording.
export const LONG_RECORDING_MS = 270_000;
// A live recording takes as long to write as it lasts, within about 1 s, and a pause only makes that
// longer. An import writes all its audio within about 2 s. A share of the length keeps the two apart
// when the clock is adjusted during a recording.
const IMPORT_MARGIN_MS = 1_500;
const IMPORT_MARGIN_SHARE = 1 / 4;
/**
 * Whether the audio is too long to have been spoken since the folder was created. `liveMs` is how
 * much this app knows was spoken, which no adjustment of the clock can change. Nothing was spoken
 * during `sleptMs`.
 */
export function isImportedRecording(
  {
    stats,
    files,
  }: {
    readonly stats: { readonly birthtimeMs: number };
    readonly files: { readonly wavStats: WavStats | null; readonly audioMs: number | null };
  },
  liveMs = 0,
  sleptMs = 0,
): boolean {
  const { wavStats, audioMs } = files;
  if (wavStats === null || audioMs === null || stats.birthtimeMs <= 0) return false;
  const writtenInMs = wavStats.mtimeMs - stats.birthtimeMs;
  // Audio dated before its folder only proves that the clock was set back.
  return (
    writtenInMs > -IMPORT_MARGIN_MS &&
    audioMs - Math.max(writtenInMs - sleptMs, liveMs) >
      Math.max(IMPORT_MARGIN_MS, audioMs * IMPORT_MARGIN_SHARE)
  );
}

/** When the computer slept, or this app was stopped: nothing could be observed. */
export interface Sleep {
  readonly fromMs: number;
  readonly toMs: number;
}

export function sleptBetween(
  sleeps: ReadonlyArray<Sleep>,
  fromMs: number,
  untilMs: number,
): number {
  let sleptMs = 0;
  for (const sleep of sleeps) {
    sleptMs += Math.max(0, Math.min(untilMs, sleep.toMs) - Math.max(fromMs, sleep.fromMs));
  }
  return sleptMs;
}

export interface RetryCandidate {
  readonly id: string;
  readonly createdAtMs: number;
  readonly imported: boolean;
  readonly audioBytes: number | null;
  /** When Jarvis or this app first counted its transcript as finished. */
  readonly finishedAtMs: number | null;
}

export interface RetrySource extends Pick<RetryCandidate, "id"> {
  readonly audioBytes: number;
  readonly finishedAtMs: number;
}

/** Whether `folder` has exactly the size of a recording that was finished before it was made. */
export function isCopyOfFinished(
  folder: Pick<RetryCandidate, "id" | "createdAtMs" | "audioBytes">,
  folders: ReadonlyArray<RetryCandidate>,
): boolean {
  return folders.some(
    ({ id, audioBytes, finishedAtMs }) =>
      id !== folder.id &&
      audioBytes !== null &&
      audioBytes === folder.audioBytes &&
      (finishedAtMs ?? Infinity) <= folder.createdAtMs,
  );
}

/**
 * The import that is the second transcription of `source`: a copy of exactly the same size, made
 * after it was finished. It is ambiguous when another finished recording has that size too.
 */
export function findRetry<Folder extends RetryCandidate>(
  source: RetrySource,
  folders: ReadonlyArray<Folder>,
): Folder | "ambiguous" | null {
  const alike = folders.filter(({ audioBytes }) => audioBytes === source.audioBytes);
  const [retry, ...more] = alike.filter(
    ({ imported, createdAtMs }) => imported && createdAtMs >= source.finishedAtMs,
  );
  if (retry === undefined) return null;
  const others = alike.filter(
    ({ id, imported, finishedAtMs }) =>
      !imported && id !== source.id && (finishedAtMs ?? Infinity) <= retry.createdAtMs,
  );
  return more.length === 0 && others.length === 0 ? retry : "ambiguous";
}
