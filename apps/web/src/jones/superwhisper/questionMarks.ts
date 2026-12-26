import { create } from "zustand";
import type { QuestionMark } from "./splitTranscript";

interface QuestionMarksEntry {
  /** Null until the desktop accepts the capture these marks were pressed for. */
  readonly armId: string | null;
  readonly marks: ReadonlyArray<QuestionMark>;
}

interface QuestionMarksState {
  /** Keyed by the capture's target key. */
  readonly entries: Readonly<Record<string, QuestionMarksEntry>>;
  /** Captures whose recording is already in the answers; only the desktop's receipt is pending. */
  readonly settledArmIds: ReadonlySet<string>;
}

const STORAGE_KEY = "jones.superwhisper.questionMarks.v1";
export const MAX_QUESTION_MARKS = 200;

function parseEntry(value: unknown): QuestionMarksEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const { armId, marks } = value as Record<string, unknown>;
  if (armId !== null && typeof armId !== "string") return null;
  if (!Array.isArray(marks) || marks.length === 0 || marks.length > MAX_QUESTION_MARKS) return null;
  const parsed: QuestionMark[] = [];
  for (const mark of marks as unknown[]) {
    if (typeof mark !== "object" || mark === null) return null;
    const { questionId, pressedAt } = mark as Record<string, unknown>;
    if (typeof questionId !== "string" || !Number.isFinite(pressedAt)) return null;
    parsed.push({ questionId, pressedAt: pressedAt as number });
  }
  return { armId, marks: parsed };
}

function readPersisted(): QuestionMarksState["entries"] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null");
    if (typeof stored !== "object" || stored === null) return {};
    return Object.fromEntries(
      Object.entries(stored).flatMap(([key, value]) => {
        const entry = parseEntry(value);
        return entry ? [[key, entry]] : [];
      }),
    );
  } catch {
    // Unreadable marks only cost the split; the first question still gets the recording.
    return {};
  }
}

export const useQuestionMarks = create<QuestionMarksState>(() => ({
  entries: readPersisted(),
  settledArmIds: new Set(),
}));

function write(entries: QuestionMarksState["entries"]) {
  useQuestionMarks.setState({ entries });
  try {
    if (Object.keys(entries).length === 0) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Without storage the marks last until this window reloads.
  }
}

function keepEntries(keep: (entry: QuestionMarksEntry, key: string) => boolean) {
  const current = Object.entries(useQuestionMarks.getState().entries);
  const kept = current.filter(([key, entry]) => keep(entry, key));
  if (kept.length !== current.length) write(Object.fromEntries(kept));
}

export function setQuestionMarks(key: string, entry: QuestionMarksEntry) {
  write({ ...useQuestionMarks.getState().entries, [key]: entry });
}

/** Ties the marks pressed while the capture was starting to the capture the desktop made. */
export function bindQuestionMarks(key: string, armId: string) {
  const entry = useQuestionMarks.getState().entries[key];
  if (!entry || entry.armId === armId) return;
  if (entry.armId === null) setQuestionMarks(key, { ...entry, armId });
  else keepEntries((_, other) => other !== key);
}

export function removeQuestionMarks(armId: string) {
  keepEntries((entry) => entry.armId !== armId);
}

/** Drops marks pressed for a capture that never started. */
export function discardUnboundQuestionMarks(key: string) {
  keepEntries((entry, other) => other !== key || entry.armId !== null);
}

/** Drops marks whose capture is neither active nor starting, such as one that ended unobserved. */
export function pruneQuestionMarks(
  activeArmIds: ReadonlySet<string>,
  isStarting: (key: string) => boolean,
) {
  keepEntries(
    (entry, key) => (entry.armId !== null && activeArmIds.has(entry.armId)) || isStarting(key),
  );
}

export function settleQuestionCapture(armId: string) {
  useQuestionMarks.setState(({ settledArmIds }) => ({
    settledArmIds: new Set([...settledArmIds, armId].slice(-64)),
  }));
}

export function resetQuestionMarksForTests() {
  write({});
  useQuestionMarks.setState({ settledArmIds: new Set() });
}

/** Reads storage again, as a renderer reload does. */
export function rehydrateQuestionMarksForTests() {
  useQuestionMarks.setState({ entries: readPersisted(), settledArmIds: new Set() });
}
