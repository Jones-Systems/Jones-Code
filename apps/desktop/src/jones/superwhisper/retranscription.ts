import type { WavStats } from "./metaParser.ts";

// Jarvis hands recordings longer than this to Superwhisper a second time, as a new recording.
export const LONG_RECORDING_MS = 270_000;
// A live recording's audio matches the time from its folder to its last WAV write within about
// 1 s, and a pause only makes that time longer. An import writes all its audio within about 2 s.
const IMPORT_MARGIN_MS = 1_500;
// An import normally keeps its source's length. One measured import was 14 s longer.
const SAME_LENGTH_MS = 1_000;
const LONGEST_GROWTH_MS = 15_000;

/** Whether the audio is too long to have been spoken since the folder was created. */
export function isImportedRecording({
  stats,
  files,
}: {
  readonly stats: { readonly birthtimeMs: number };
  readonly files: { readonly wavStats: WavStats | null; readonly audioMs: number | null };
}): boolean {
  return (
    files.wavStats !== null &&
    files.audioMs !== null &&
    stats.birthtimeMs > 0 &&
    files.audioMs - (files.wavStats.mtimeMs - stats.birthtimeMs) > IMPORT_MARGIN_MS
  );
}

export interface RetrySource {
  readonly id: string;
  readonly audioMs: number;
  /** When its transcript was written. Jarvis imports it only after that. */
  readonly finishedAtMs: number;
}

export interface RetryCandidate {
  readonly id: string;
  readonly createdAtMs: number;
  readonly imported: boolean;
  readonly audioMs: number | null;
  readonly finishedAtMs: number | null;
}

/**
 * The import that is the second transcription of `source`. It is ambiguous when several could be,
 * or when another long recording could be the import's source.
 */
export function findRetry<Folder extends RetryCandidate>(
  source: RetrySource,
  folders: ReadonlyArray<Folder>,
): Folder | "ambiguous" | null {
  const sources = [source];
  for (const { id, imported, audioMs, finishedAtMs } of folders) {
    if (id === source.id || imported || audioMs === null || finishedAtMs === null) continue;
    if (audioMs > LONG_RECORDING_MS) sources.push({ id, audioMs, finishedAtMs });
  }
  const retries: Folder[] = [];
  for (const folder of folders) {
    const { imported, audioMs, createdAtMs } = folder;
    if (!imported || audioMs === null) continue;
    const earlier = sources.filter(({ finishedAtMs }) => finishedAtMs <= createdAtMs);
    const sameLength = earlier.filter((item) => Math.abs(audioMs - item.audioMs) <= SAME_LENGTH_MS);
    const possible =
      sameLength.length > 0
        ? sameLength
        : earlier.filter(
            (item) => audioMs > item.audioMs && audioMs - item.audioMs <= LONGEST_GROWTH_MS,
          );
    if (!possible.includes(source)) continue;
    if (possible.length > 1) return "ambiguous";
    retries.push(folder);
  }
  return retries.length > 1 ? "ambiguous" : (retries[0] ?? null);
}
