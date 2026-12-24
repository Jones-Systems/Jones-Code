import {
  SUPERWHISPER_TIMELINE_MAX_SEGMENT_CHARS,
  SUPERWHISPER_TIMELINE_MAX_SEGMENTS,
  type SuperwhisperTimeline,
} from "@t3tools/contracts/jones/superwhisper";

import { jsonObject } from "./metaParser.ts";

// Superwhisper creates the recording folder about 0.3 s before the audio starts.
const FOLDER_TO_AUDIO_MS = 300;
// Pausing or re-transcribing separates the audio's length from its wall-clock span.
const MAX_CLOCK_DISAGREEMENT_MS = 2_000;

/** `segments` are `{ text, start, end }` in seconds. One bad entry rejects them all. */
function parseSegments(value: unknown): SuperwhisperTimeline["segments"] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > SUPERWHISPER_TIMELINE_MAX_SEGMENTS
  ) {
    return null;
  }
  const segments: Array<SuperwhisperTimeline["segments"][number]> = [];
  let previousStart = 0;
  for (const entry of value) {
    const segment = jsonObject(entry);
    if (segment === null) return null;
    const { text, start, end } = segment;
    if (
      typeof text !== "string" ||
      text.length > SUPERWHISPER_TIMELINE_MAX_SEGMENT_CHARS ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < previousStart ||
      end < start
    ) {
      return null;
    }
    previousStart = start;
    segments.push({ text, startMs: Math.round(start * 1_000), endMs: Math.round(end * 1_000) });
  }
  return segments;
}

/** The recording's word timing on the wall clock, or null when it cannot be trusted. */
export function recordingTimeline(input: {
  readonly segments: unknown;
  readonly durationMs: number | null;
  readonly folderBirthtimeMs: number;
  readonly wavMtimeMs: number | null;
}): SuperwhisperTimeline | null {
  const { durationMs, folderBirthtimeMs, wavMtimeMs } = input;
  if (durationMs === null || durationMs <= 0 || wavMtimeMs === null || folderBirthtimeMs <= 0) {
    return null;
  }
  const span = wavMtimeMs - folderBirthtimeMs;
  if (!(Math.abs(span - durationMs) <= MAX_CLOCK_DISAGREEMENT_MS)) return null;
  const segments = parseSegments(input.segments);
  const last = segments?.at(-1);
  if (!segments || !last || last.endMs > durationMs + MAX_CLOCK_DISAGREEMENT_MS) return null;
  return { recordingStartedAtMs: Math.round(folderBirthtimeMs + FOLDER_TO_AUDIO_MS), segments };
}
