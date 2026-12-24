import { SUPERWHISPER_TIMELINE_MAX_SEGMENTS } from "@t3tools/contracts/jones/superwhisper";
import { describe, expect, it } from "vite-plus/test";

import { recordingTimeline } from "./recordingTimeline.ts";

const START = 1_800_000_000_000;
const words = [
  { text: "Use", start: 0.1, end: 0.3 },
  { text: " blue.", start: 0.3, end: 0.62 },
];
const timeline = (overrides: Partial<Parameters<typeof recordingTimeline>[0]> = {}) =>
  recordingTimeline({
    segments: words,
    durationMs: 5_000,
    folderBirthtimeMs: START,
    wavMtimeMs: START + 5_400,
    ...overrides,
  });

describe("recordingTimeline", () => {
  it("places the words on the wall clock", () => {
    expect(timeline()).toEqual({
      recordingStartedAtMs: START + 300,
      segments: [
        { text: "Use", startMs: 100, endMs: 300 },
        { text: " blue.", startMs: 300, endMs: 620 },
      ],
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", []],
    ["not a list", { text: "Use", start: 0, end: 1 }],
    ["a string time", [{ text: "Use", start: "0", end: 1 }]],
    ["a non-finite time", [{ text: "Use", start: 0, end: Number.POSITIVE_INFINITY }]],
    ["a negative time", [{ text: "Use", start: -1, end: 1 }]],
    ["an end before its start", [{ text: "Use", start: 1, end: 0.5 }]],
    ["words out of order", [words[1], words[0]]],
    ["one bad entry", [...words, null]],
    ["an oversized word", [{ text: "a".repeat(300), start: 0, end: 1 }]],
    ["too many words", Array(SUPERWHISPER_TIMELINE_MAX_SEGMENTS + 1).fill(words[0])],
    ["words past the end", [{ text: "Use", start: 0, end: 9 }]],
  ])("omits word timing that is %s", (_, segments) => {
    expect(timeline({ segments })).toBeNull();
  });

  it("omits timing when a pause or a later transcription separates the clocks", () => {
    expect(timeline({ wavMtimeMs: START + 7_000 })).not.toBeNull();
    expect(timeline({ wavMtimeMs: START + 7_001 })).toBeNull();
    expect(timeline({ wavMtimeMs: START + 2_999 })).toBeNull();
    expect(timeline({ wavMtimeMs: null })).toBeNull();
    expect(timeline({ durationMs: null })).toBeNull();
    expect(timeline({ folderBirthtimeMs: 0 })).toBeNull();
  });
});
