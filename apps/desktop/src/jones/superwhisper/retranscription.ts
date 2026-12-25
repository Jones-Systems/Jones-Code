import type { WavAudio, WavStats } from "./metaParser.ts";

// Jarvis hands recordings longer than this to Superwhisper a second time, as a new recording.
export const LONG_RECORDING_MS = 270_000;
// A live recording takes as long to write as it lasts, within about 1 s, and a pause only makes that
// longer. An import writes all its audio within about 2 s. A share of the length keeps the two apart
// when the clock is adjusted during a recording.
const IMPORT_MARGIN_MS = 1_500;
const IMPORT_MARGIN_SHARE = 1 / 4;
// An import normally keeps its source's length. One measured import was 14 s longer, and Jarvis
// accepts up to 30 s.
const SAME_LENGTH_MS = 1_000;
const LONGEST_GROWTH_MS = 30_000;

/**
 * Whether finished audio is too long to have been spoken since the folder was created. `watchedMs`
 * is how long this app saw it unfinished, which no adjustment of the clock can change.
 */
export function isImportedRecording(
  {
    stats,
    files,
  }: {
    readonly stats: { readonly birthtimeMs: number };
    readonly files: WavAudio & { readonly wavStats: WavStats | null };
  },
  watchedMs = 0,
): boolean {
  const { wavStats, audioMs, audioState } = files;
  if (wavStats === null || audioMs === null || audioState === "open" || stats.birthtimeMs <= 0) {
    return false;
  }
  const writtenInMs = wavStats.mtimeMs - stats.birthtimeMs;
  // Audio dated before its folder only proves that the clock was set back.
  return (
    writtenInMs > -IMPORT_MARGIN_MS &&
    audioMs - Math.max(writtenInMs, watchedMs) >
      Math.max(IMPORT_MARGIN_MS, audioMs * IMPORT_MARGIN_SHARE)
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
  /**
   * The earliest that Jarvis can have counted it as finished, which can be before this app does.
   * Null while it is being recorded.
   */
  readonly finishedAtMs: number | null;
}

/**
 * The import that is the second transcription of `source`. Any earlier long recording that is as
 * long as an import, or a little shorter, could be its source. Jarvis imports a recording once, so
 * one that already has an import of its own is ruled out. Anything still open is ambiguous.
 */
export function findRetry<Folder extends RetryCandidate>(
  source: RetrySource,
  folders: ReadonlyArray<Folder>,
): Folder | "ambiguous" | null {
  const sources: RetrySource[] = [source];
  for (const { id, imported, audioMs, finishedAtMs } of folders) {
    if (id === source.id || imported || audioMs === null || finishedAtMs === null) continue;
    if (audioMs > LONG_RECORDING_MS) sources.push({ id, audioMs, finishedAtMs });
  }
  const imports = folders.flatMap((folder) => {
    const { imported, audioMs, createdAtMs } = folder;
    if (!imported || audioMs === null) return [];
    const possible = sources.filter(
      (item) =>
        item.finishedAtMs <= createdAtMs &&
        audioMs >= item.audioMs - SAME_LENGTH_MS &&
        audioMs <= item.audioMs + LONGEST_GROWTH_MS,
    );
    return [{ folder, possible }];
  });
  const settled = new Set(
    imports.flatMap(({ possible }) => (possible.length === 1 ? [possible[0]!] : [])),
  );
  const own = imports.filter(({ possible }) =>
    settled.has(source)
      ? possible.length === 1 && possible[0] === source
      : possible.includes(source),
  );
  if (own.length === 0) return null;
  const [only] = own;
  return own.length === 1 && only!.possible.every((item) => item === source || settled.has(item))
    ? only!.folder
    : "ambiguous";
}
