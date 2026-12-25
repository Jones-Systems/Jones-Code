// oxlint-disable effecttsgo/node-builtin-import -- The synthetic recordings are real files with set modification times.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { inspectRecordingFolder } from "./metaParser.ts";
import { delaysImportUntilMs, recordingPhase } from "./recordingActivity.ts";
import { wav } from "./superwhisperTestFiles.ts";

const WRITTEN = 1_800_000_000_000;
const FOLDER = WRITTEN - 50_000;
let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-superwhisper-activity-"));
});
afterEach(() => NodeFSP.rm(dir, { recursive: true }));

async function inspect(audio: Buffer | null, meta?: Record<string, unknown>) {
  if (audio) {
    const path = NodePath.join(dir, "output.wav");
    await NodeFSP.writeFile(path, audio);
    await NodeFSP.utimes(path, WRITTEN / 1_000, WRITTEN / 1_000);
  }
  if (meta) await NodeFSP.writeFile(NodePath.join(dir, "meta.json"), JSON.stringify(meta));
  const result = await inspectRecordingFolder(dir, { modeProfile: "auto", modeHints: new Map() });
  const until = delaysImportUntilMs(result, FOLDER);
  return { phase: recordingPhase(result), seconds: until && (until - WRITTEN) / 1_000 };
}

// The expected waits are those of Jarvis's `superwhisper_activity.py`.
describe("a recording's phase, and the seconds it holds back a Jarvis import", () => {
  it.each([
    { name: "a folder without audio", audio: null, phase: "empty", seconds: 190 },
    { name: "open audio", audio: wav(20, true), phase: "recording", seconds: 240 },
    { name: "unreadable audio", audio: Buffer.from("wave"), phase: "recording", seconds: 240 },
    { name: "closed audio", audio: wav(20), phase: "transcribing", seconds: 120 },
    {
      name: "a finished transcript",
      audio: wav(20),
      meta: { rawResult: "a", modeName: "Voice" },
      phase: "finished",
      seconds: 0,
    },
    {
      name: "an empty transcript",
      audio: wav(20),
      meta: { rawResult: "", duration: 20_000, processingTime: 500 },
      phase: "finished",
      seconds: 120,
    },
    {
      name: "text that still has to be formatted",
      audio: wav(20),
      meta: { rawResult: "a", result: "a", modeName: "Voice", languageModelKey: "model" },
      phase: "finished",
      seconds: 120,
    },
    {
      name: "formatted text",
      audio: wav(20),
      meta: { rawResult: "a", llmResult: "A.", languageModelName: "Model" },
      phase: "finished",
      seconds: 0,
    },
  ])("$name", async ({ audio, meta, phase, seconds }) => {
    expect(await inspect(audio, meta)).toEqual({ phase, seconds });
  });
});
