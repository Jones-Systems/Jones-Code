import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";

/** The RN app keeps these in its own SQLite store, not in client-runtime, so Nitro has a file too. */
export const PREFERENCES_FILE = "preferences.json";

let reading: Promise<string | undefined | null> | undefined;

/**
 * Reads the saved preferences, once, off the JavaScript thread. Apart from `preferences.ts` so that launch
 * can start the read before that module and what it imports are evaluated.
 */
export function readPreferencesFile(): Promise<string | undefined | null> {
  return (reading ??= readDocumentFileMovedFromCache(t3Platform(), PREFERENCES_FILE).catch(() => {
    reading = undefined;
    // Missing is a successful read. A failed read must be retried before writing.
    return null;
  }));
}

/** Clears the cached preferences read to simulate a fresh app launch in tests. */
export function resetPreferencesFileForTest(): void {
  reading = undefined;
}
