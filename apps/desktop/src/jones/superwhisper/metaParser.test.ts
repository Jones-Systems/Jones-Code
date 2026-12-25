// oxlint-disable effecttsgo/node-builtin-import -- Synthetic files exercise native link, replacement, and byte-identity checks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { inspectRecordingFolder, readRecordingFiles, readRegularFileSafe } from "./metaParser.ts";
import { delaysImportUntilMs, recordingPhase } from "./recordingActivity.ts";
import { readSuperwhisperModeHints } from "./rootResolver.ts";
import { EARLY_META, wav } from "./superwhisperFixtures.ts";

const withFolder = (run: (folder: string) => Promise<void>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-meta-" });
    const folder = NodePath.join(root, "recordings", "sample");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(folder, { recursive: true });
      await run(folder);
    });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const inspect = (
  folder: string,
  modeProfile: "auto" | "formatted" | "raw" = "auto",
  modeHints = new Map<string, boolean>(),
) => inspectRecordingFolder(folder, { modeProfile, modeHints });

describe("Superwhisper recording metadata", () => {
  it.effect("rejects links, nonregular paths and metadata beyond one MiB", () =>
    withFolder(async (folder) => {
      const meta = NodePath.join(folder, "meta.json");
      const target = NodePath.join(folder, "external.json");
      const max = 1_048_576;
      assert.isTrue((await inspect(folder)).bothMissing);
      assert.deepEqual(await readRegularFileSafe(meta, max), { kind: "missing" });
      await NodeFSP.writeFile(target, JSON.stringify({ rawResult: "private", modeName: "Voice" }));
      await NodeFSP.symlink(target, meta);
      const symlinked = await inspect(folder);
      assert.isFalse(symlinked.bothMissing);
      assert.isFalse(symlinked.hasRecordingFiles);
      assert.isTrue(symlinked.hasInvalidRecordingFile);
      assert.deepEqual(await readRegularFileSafe(meta, max), { kind: "invalid" });
      assert.deepEqual(await readRegularFileSafe(folder, max), { kind: "invalid" });
      await NodeFSP.writeFile(target, Buffer.alloc(max + 1));
      assert.deepEqual(await readRegularFileSafe(target, max), { kind: "invalid" });
      await NodeFSP.writeFile(target, Buffer.alloc(max));
      const exact = await readRegularFileSafe(target, max);
      if (exact.kind !== "ready") throw new Error("Expected a valid file at the size limit");
      assert.equal(exact.bytes.length, max);
    }),
  );

  it.effect("reads the audio length of a finished, growing or damaged WAV", () =>
    withFolder(async (folder) => {
      const wav = NodePath.join(folder, "output.wav");
      const audioMs = async (bytes: Buffer) => {
        await NodeFSP.writeFile(wav, bytes);
        return (await readRecordingFiles(folder)).audioMs;
      };
      // macOS pads the header so that the audio starts at 4096 bytes.
      const bytes = Buffer.alloc(4_096 + 48_000);
      bytes.write("RIFF", 0, "latin1");
      bytes.write("WAVEfmt ", 8, "latin1");
      bytes.writeUInt32LE(16, 16);
      bytes.writeUInt32LE(32_000, 28);
      bytes.write("FLLR", 36, "latin1");
      bytes.writeUInt32LE(4_044, 40);
      bytes.write("data", 4_088, "latin1");
      assert.equal(await audioMs(bytes), 1_500);
      bytes.writeUInt32LE(32_000, 4_092);
      assert.equal(await audioMs(bytes), 1_000);
      bytes.writeUInt32LE(0xffffffff, 4_092);
      assert.equal(await audioMs(bytes), 1_500);
      assert.isNull(await audioMs(bytes.subarray(0, 40)));
      assert.isNull(await audioMs(Buffer.from("wave")));
    }),
  );

  it.effect("retries partial JSON and reopens atomic replacements with an exact byte digest", () =>
    withFolder(async (folder) => {
      const file = NodePath.join(folder, "meta.json");
      const replacement = NodePath.join(folder, "replacement.json");
      const partial = '{"rawResult": ';
      await NodeFSP.writeFile(file, partial);
      const incomplete = await inspect(folder, "raw");
      assert.equal(incomplete.kind, "transient");
      assert.isTrue(incomplete.hasRecordingFiles);
      assert.equal(
        incomplete.metaSha256,
        NodeCrypto.createHash("sha256").update(partial).digest("hex"),
      );
      await NodeFSP.symlink(file, NodePath.join(folder, "output.wav"));

      const finalBytes = Buffer.from(' { "rawResult": " first ", "result": " second " }\n', "utf8");
      await NodeFSP.writeFile(replacement, finalBytes);
      await NodeFSP.rename(replacement, file);
      const complete = await inspect(folder, "raw");
      if (complete.kind !== "ready") throw new Error("Expected replacement metadata");
      assert.deepEqual(complete.completion, {
        rawText: "first",
        text: "second",
        usedLlmResult: false,
      });
      assert.equal(
        complete.metaSha256,
        NodeCrypto.createHash("sha256").update(finalBytes).digest("hex"),
      );
      assert.isNull(complete.wavStats);
    }),
  );

  it.effect("does not report recording files when metadata lstat fails transiently", () =>
    withFolder(async (folder) => {
      const files = await readRecordingFiles(NodePath.join(folder, "a".repeat(300)));
      assert.equal(files.kind, "transient");
      assert.isFalse(files.hasRecordingFiles);
      assert.isFalse(files.hasInvalidRecordingFile);
      assert.isFalse(files.bothMissing);
    }),
  );

  it.effect(
    "requires both raw and LLM results in formatted mode, and treats blank fields as absent",
    () =>
      withFolder(async (folder) => {
        const meta = NodePath.join(folder, "meta.json");
        for (const [rawResult, llmResult] of [
          ["raw", " "],
          ["", "edited"],
          [" ", undefined],
        ]) {
          await NodeFSP.writeFile(
            meta,
            JSON.stringify({ rawResult, llmResult, result: "fallback", modeName: "Voice" }),
          );
          const result = await inspect(folder, "formatted");
          if (result.kind !== "ready") throw new Error("Expected readable metadata");
          assert.isTrue(result.expectsLlmPostProcessing);
          assert.isNull(result.completion);
        }
        await NodeFSP.writeFile(
          meta,
          '{"rawResult":" raw ", "llmResult":" edited ", "result":" ignored "}',
        );
        const complete = await inspect(folder, "formatted");
        if (complete.kind !== "ready") throw new Error("Expected formatted metadata");
        assert.deepEqual(complete.completion, {
          rawText: "raw",
          text: "edited",
          usedLlmResult: true,
        });
      }),
  );

  it.effect("accepts raw and Voice output and trims descriptive metadata", () =>
    withFolder(async (folder) => {
      await NodeFSP.writeFile(
        NodePath.join(folder, "meta.json"),
        JSON.stringify({
          rawResult: " speech ",
          result: " ",
          modeName: " VOICE ",
          modelName: " Speech ",
          datetime: " 2026-01-01 ",
          duration: 81_400,
          processingTime: 0.5,
        }),
      );
      for (const profile of ["auto", "raw"] as const) {
        const result = await inspect(folder, profile);
        if (result.kind !== "ready") throw new Error("Expected voice metadata");
        assert.deepEqual(result.completion, {
          text: "speech",
          rawText: "speech",
          usedLlmResult: false,
        });
        assert.include(result.metadata, {
          modeName: "VOICE",
          modelName: "Speech",
          datetime: "2026-01-01",
          duration: 81_400,
          processingTime: 0.5,
        });
      }
    }),
  );

  it.effect("prefers mode hints, then LLM evidence, and requires evidence to infer raw mode", () =>
    withFolder(async (folder) => {
      const modes = NodePath.resolve(folder, "..", "..", "modes");
      await NodeFSP.mkdir(modes);
      await NodeFSP.writeFile(
        NodePath.join(modes, "format.json"),
        '{"key":"format","languageModelID":"id"}',
      );
      await NodeFSP.writeFile(
        NodePath.join(modes, "raw.json"),
        '{"name":"Custom Raw","languageModelID":" "}',
      );
      const hints = await readSuperwhisperModeHints(NodePath.dirname(folder));
      const cases = [
        {
          metadata: { modeName: "FORMAT", result: "speech", processingTime: 0 },
          formatted: true,
          text: null,
        },
        {
          metadata: { modeName: "Custom Raw", languageModelName: "format", llmResult: "edited" },
          formatted: false,
          text: "speech",
        },
        {
          metadata: { modeName: "Voice", languageModelName: " language model " },
          formatted: true,
          text: null,
        },
        { metadata: { modeName: "Voice", llmResult: "edited" }, formatted: true, text: "edited" },
        {
          metadata: { result: "raw final", processingTime: 0 },
          formatted: false,
          text: "raw final",
        },
        { metadata: { result: "raw final", processingTime: "0" }, formatted: true, text: null },
        { metadata: {}, formatted: true, text: null },
      ];
      for (const { metadata, formatted, text } of cases) {
        await NodeFSP.writeFile(
          NodePath.join(folder, "meta.json"),
          JSON.stringify({ rawResult: "speech", ...metadata }),
        );
        const result = await inspect(folder, "auto", hints);
        if (result.kind !== "ready") throw new Error("Expected readable metadata");
        assert.equal(result.expectsLlmPostProcessing, formatted);
        assert.equal(result.completion?.text ?? null, text);
      }
    }),
  );

  it.effect(
    "completes finished empty recordings while keeping in-progress empty flushes open",
    () =>
      withFolder(async (folder) => {
        const meta = NodePath.join(folder, "meta.json");
        await NodeFSP.writeFile(
          meta,
          JSON.stringify({
            modeName: "Custom",
            languageModelName: "Sonnet 5.5",
            duration: 0,
            processingTime: 0,
            rawResult: "",
            result: "",
          }),
        );
        const inProgress = await inspect(folder, "auto");
        if (inProgress.kind !== "ready") throw new Error("Expected readable flush metadata");
        assert.isNull(inProgress.completion);

        await NodeFSP.writeFile(
          meta,
          JSON.stringify({
            modeName: "Custom",
            languageModelName: "Sonnet 5.5",
            duration: 17_538,
            processingTime: 20_466,
            rawResult: "",
            result: "",
          }),
        );
        const finished = await inspect(folder, "auto");
        if (finished.kind !== "ready") throw new Error("Expected readable finished metadata");
        assert.deepEqual(finished.completion, {
          text: "",
          rawText: "",
          usedLlmResult: false,
        });
      }),
  );

  // The waits are those of Jarvis's `superwhisper_activity.py`.
  const said = { rawResult: "a", result: "a", modeName: "Voice" };
  it.effect.each([
    { name: "no audio", audio: null, meta: null, phase: "empty", seconds: 190 },
    { name: "unreadable audio", audio: Buffer.from("wave"), phase: "unfinished", seconds: 120 },
    { name: "an open header", audio: wav(20, true), phase: "unfinished", seconds: 120 },
    { name: "running audio", audio: wav(20), phase: "unfinished", seconds: 120 },
    { name: "a transcript", meta: said, phase: "finished", seconds: 0 },
    {
      name: "an empty transcript",
      meta: { rawResult: "", duration: 20_000, processingTime: 500 },
      phase: "finished",
      seconds: 120,
    },
    {
      name: "text still to be formatted",
      meta: { ...said, languageModelKey: "model" },
      phase: "finished",
      seconds: 120,
    },
    {
      name: "formatted text",
      meta: { ...said, llmResult: "A.", languageModelName: "Model" },
      phase: "finished",
      seconds: 0,
    },
  ])(
    "finds a recording with $name $phase and holds back Jarvis for $seconds s",
    ({ audio = wav(20), meta = EARLY_META, phase, seconds }) =>
      withFolder(async (folder) => {
        const written = 1_800_000_000;
        if (audio) {
          await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), audio);
          await NodeFSP.utimes(NodePath.join(folder, "output.wav"), written, written);
        }
        if (meta) await NodeFSP.writeFile(NodePath.join(folder, "meta.json"), JSON.stringify(meta));
        const result = await inspect(folder);
        assert.equal(recordingPhase(result), phase);
        const until = delaysImportUntilMs(result, (written - 50) * 1_000);
        assert.equal(until && until / 1_000 - written, seconds);
      }),
  );
});
