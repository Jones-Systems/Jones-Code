import {
  SuperwhisperLossSchema,
  superwhisperLossVerdict,
  type SuperwhisperCapturePhase,
  type SuperwhisperFailureCode,
  type SuperwhisperLoss,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { makeStateFile, readStateFile } from "./stateFile.ts";

const MAX_ENTRIES = 32;
const KEEP_MS = 14 * 86_400_000;

const Entry = Schema.Struct({
  ...Struct.omit(SuperwhisperLossSchema.fields, ["ageMs", "failureCode"]),
  /** Null while the capture goes on, so a crash leaves it behind. */
  failureCode: Schema.NullOr(SuperwhisperLossSchema.fields.failureCode),
  /** A hash that only says whether two captures had the same recording. It never leaves here. */
  recording: Schema.NullOr(Schema.String),
  atMs: Schema.Finite,
});
type Entry = typeof Entry.Type;
const isEntry = Schema.is(Entry);

export interface CaptureEvidence {
  readonly captureId: string;
  readonly target: SuperwhisperTarget;
  readonly phase: SuperwhisperCapturePhase;
  readonly hadAudio: boolean;
  readonly recording: string | null;
  readonly deliveryId: string | null;
}

/**
 * Captures whose words were lost, until the server that owns them has them. It holds no words,
 * titles, question IDs, folder names or paths.
 */
export async function loadLossJournal(options: {
  readonly stateFilePath?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly nowMs: () => number;
  /** How long a later capture can still take the same recording, whose words then arrive late. */
  readonly holdMs: number;
}) {
  const { stateFilePath, appVersion = null, nowMs, holdMs } = options;
  const isKept = ({ atMs }: Entry) => nowMs() - atMs < KEEP_MS;
  const stored = await readStateFile(stateFilePath);
  const saved =
    typeof stored === "object" && stored !== null && "entries" in stored ? stored.entries : null;
  let entries: ReadonlyArray<Entry> = Array.isArray(saved)
    ? saved.filter(isEntry).filter(isKept).slice(-MAX_ENTRIES)
    : [];
  const file = makeStateFile(stateFilePath, () => ({ version: 1, entries }));
  /** Captures of this run that still go on. */
  let live = new Map<string, Entry>();

  const replace = (next: ReadonlyArray<Entry>) => {
    entries = next.filter(isKept).slice(-MAX_ENTRIES);
    file.save();
  };
  const toEntry = (
    { target, ...evidence }: CaptureEvidence,
    failureCode: SuperwhisperFailureCode | null,
  ): Entry => ({
    ...evidence,
    environmentId: target.environmentId ?? null,
    threadId: target.kind === "draft" ? null : target.threadId,
    draftId: target.kind === "draft" ? target.draftId : null,
    failureCode,
    appVersion,
    atMs: nowMs(),
  });
  /** A recording counts once, for the last capture that had it. */
  const settle = (entry: Entry) => {
    const { failureCode, hadAudio } = entry;
    const hadRecording = entry.recording !== null && failureCode !== "recording_taken";
    const others = entries.filter(
      ({ captureId, recording }) =>
        captureId !== entry.captureId &&
        (!hadRecording || recording !== entry.recording || live.has(captureId)),
    );
    const isLoss = failureCode !== null && superwhisperLossVerdict(failureCode, hadAudio) !== null;
    if (isLoss || others.length !== entries.length) replace(isLoss ? [...others, entry] : others);
  };

  return {
    /** Keeps what a crash would otherwise lose: every capture that has audio now. */
    track(captures: ReadonlyArray<CaptureEvidence>): void {
      const next = new Map<string, Entry>();
      for (const capture of captures) {
        if (!capture.hadAudio) continue;
        const before = live.get(capture.captureId);
        const isSame =
          before?.phase === capture.phase &&
          before.recording === capture.recording &&
          before.deliveryId === capture.deliveryId;
        next.set(capture.captureId, isSame ? before : toEntry(capture, null));
      }
      const changed =
        next.size !== live.size || [...next].some(([id, entry]) => live.get(id) !== entry);
      if (!changed) return;
      const others = entries.filter(({ captureId }) => !live.has(captureId));
      live = next;
      replace([...others, ...next.values()]);
    },
    /** Ends a capture. A null code means the app has its words. */
    end(capture: CaptureEvidence, failureCode: SuperwhisperFailureCode | null): void {
      live.delete(capture.captureId);
      settle(toEntry(capture, failureCode));
    },
    /** Ends a capture that an earlier run left behind. */
    settleInterrupted(captureId: string, failureCode: SuperwhisperFailureCode | null): void {
      const entry = entries.find((candidate) => candidate.captureId === captureId);
      if (entry === undefined || entry.failureCode !== null || live.has(captureId)) return;
      const wasDelivering = failureCode === "app_closed" && entry.phase === "delivering";
      settle({ ...entry, failureCode: wasDelivering ? "delivery_unacknowledged" : failureCode });
    },
    /** What can be reported now. While a recording can still be captured again, its loss waits. */
    due(): ReadonlyArray<SuperwhisperLoss> {
      const now = nowMs();
      const recordings = new Set([...live.values()].map(({ recording }) => recording));
      return entries.filter(isKept).flatMap(({ recording, atMs, failureCode, ...entry }) => {
        if (failureCode === null) return [];
        const ageMs = Math.max(0, now - atMs);
        if (recording !== null && (ageMs < holdMs || recordings.has(recording))) return [];
        return [{ ...entry, failureCode, ageMs }];
      });
    },
    forget(captureIds: ReadonlyArray<string>): void {
      const kept = entries.filter(
        ({ captureId, failureCode }) => failureCode === null || !captureIds.includes(captureId),
      );
      if (kept.length !== entries.length) replace(kept);
    },
    flush: file.flush,
  };
}
