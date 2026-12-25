import { describe, expect, it } from "vite-plus/test";

import { findRetry, isImportedRecording, type RetryCandidate } from "./retranscription.ts";

const START = 1_800_000_000_000;
const written = (
  audioSeconds: number,
  afterSeconds: number,
  { audioState = "closed", watched = 0 }: { audioState?: "open" | "closed"; watched?: number } = {},
) =>
  isImportedRecording(
    {
      stats: { birthtimeMs: START },
      files: {
        wavStats: { size: 1, ino: 1, mtimeMs: START + afterSeconds * 1_000 },
        audioMs: audioSeconds * 1_000,
        audioState,
      },
    },
    watched * 1_000,
  );

describe("isImportedRecording", () => {
  it.each([
    [300, 0.5],
    [271, 15],
    [5, 2],
    [4, 2],
  ])("recognizes %s s of audio written %s s after its folder", (audio, after) => {
    expect(written(audio, after)).toBe(true);
  });

  it.each([
    { name: "as recorded", audio: 60, after: 60.3 },
    { name: "after a pause", audio: 60, after: 200 },
    { name: "with the clock set back 3 s", audio: 60, after: 57.3 },
    { name: "with the clock set back 1 s in a short recording", audio: 2, after: 1.3 },
    { name: "with the clock set back a minute", audio: 300, after: 240.3 },
    { name: "with the clock set back to before it began", audio: 60, after: -540 },
  ])("keeps a live recording $name", ({ audio, after }) => {
    expect(written(audio, after)).toBe(false);
  });
});

describe("isImportedRecording while it is watched", () => {
  it("decides nothing before the audio is finished", () => {
    expect(written(5, 2, { audioState: "open" })).toBe(false);
  });

  it("trusts the time it was watched over a clock that was set back", () => {
    expect(written(5, 2, { watched: 4.75 })).toBe(false);
    expect(written(5, 2, { watched: 1.75 })).toBe(true);
  });
});

describe("findRetry", () => {
  const live = (id: string, seconds: number, at: number, finished = true): RetryCandidate => ({
    id,
    imported: false,
    audioMs: seconds * 1_000,
    createdAtMs: at,
    finishedAtMs: finished ? at + 1 : null,
  });
  const imported = (id: string, seconds: number, at: number): RetryCandidate => ({
    ...live(id, seconds, at),
    imported: true,
  });
  const match = (id: string, folders: RetryCandidate[]) => {
    const { audioMs, finishedAtMs } = folders.find((folder) => folder.id === id)!;
    const found = findRetry({ id, audioMs: audioMs!, finishedAtMs: finishedAtMs! }, folders);
    return found === null || found === "ambiguous" ? found : found.id;
  };

  it.each([
    [299, "import"],
    [298.9, null],
    [330, "import"],
    [330.1, null],
  ])("matches an import of %s s to a 300 s recording as Jarvis would", (seconds, expected) => {
    expect(match("one", [live("one", 300, 0), imported("import", seconds, 10)])).toBe(expected);
  });

  it("is ambiguous for both when a longer import has another recording's length", () => {
    const folders = [live("one", 286, 0), live("two", 300, 5), imported("import", 300, 10)];
    expect(match("one", folders)).toBe("ambiguous");
    expect(match("two", folders)).toBe("ambiguous");
  });

  it("rules out a recording that already has its own import", () => {
    const folders = [
      live("one", 286, 0),
      live("two", 300, 5),
      imported("first", 286, 10),
      imported("second", 300, 20),
    ];
    expect(match("one", folders)).toBe("first");
    expect(match("two", folders)).toBe("second");
  });

  it("rules out a recording that is still running", () => {
    const folders = [live("one", 286, 0), live("two", 300, 5, false), imported("import", 300, 10)];
    expect(match("one", folders)).toBe("import");
  });

  it("ignores recordings made after the import", () => {
    const folders = [live("one", 300, 0), imported("import", 300, 10), live("two", 300, 20)];
    expect(match("one", folders)).toBe("import");
    expect(match("two", folders)).toBeNull();
  });
});
