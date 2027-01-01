// oxlint-disable effecttsgo/node-builtin-import -- Synthetic directory and symlink fixtures exercise native root resolution.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  readSuperwhisperAppFolderDirectory,
  readSuperwhisperModeHints,
  readSuperwhisperModeHintsWithStats,
  resolveSuperwhisperRoot,
} from "./rootResolver.ts";
import { statTuple } from "./metaParser.ts";

const withHome = (run: (homeDir: string) => Promise<void>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-root-" });
    yield* Effect.promise(() => run(homeDir));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("Superwhisper's macOS folder preference", () => {
  const parent = "/Volumes/Test Recordings ";

  it.each([
    { name: "a successful read", error: null, expected: parent },
    {
      name: "a missing setting",
      error: Object.assign(new Error("Preference not found"), { code: 1 }),
      expected: null,
    },
    {
      name: "a timed-out read",
      error: Object.assign(new Error("Preference read timed out"), {
        killed: true,
        code: null,
        signal: "SIGKILL" as const,
      }),
      expected: "unread",
    },
    {
      name: "a read that could not start",
      error: Object.assign(new Error("Too many processes"), { code: "EAGAIN" }),
      expected: "unread",
    },
  ])("reads only the Superwhisper preference and handles $name", async ({ error, expected }) => {
    const result = await readSuperwhisperAppFolderDirectory((file, args, options, callback) => {
      assert.strictEqual(file, "/usr/bin/defaults");
      assert.deepEqual(args, ["read", "com.superduper.superwhisper", "appFolderDirectory"]);
      assert.include(options, { shell: false, timeout: 2_000, killSignal: "SIGKILL" });
      callback(error, `${parent}\n`);
    }).catch((cause: unknown) => (cause === error ? "unread" : Promise.reject(cause)));
    assert.strictEqual(result, expected);
  });
});

describe("Superwhisper root and mode discovery", () => {
  it.effect("uses a trimmed explicit override even when an automatic root exists", () =>
    withHome(async (homeDir) => {
      const overrideDir = NodePath.join(homeDir, "custom");
      await NodeFSP.mkdir(NodePath.join(homeDir, "superwhisper", "recordings"), {
        recursive: true,
      });
      await NodeFSP.mkdir(overrideDir);
      assert.deepEqual(
        await resolveSuperwhisperRoot({
          platform: "darwin",
          homeDir,
          overrideDir: `  ${overrideDir}  `,
        }),
        {
          status: "ready",
          recordingsDir: overrideDir,
          overrideDir,
          candidates: [overrideDir],
          message: null,
        },
      );
    }),
  );

  it.effect(
    "holds an unavailable override without falling back, including a symlink with a trailing slash",
    () =>
      withHome(async (homeDir) => {
        const actual = NodePath.join(homeDir, "superwhisper", "recordings");
        await NodeFSP.mkdir(actual, { recursive: true });
        const linked = NodePath.join(homeDir, "linked");
        await NodeFSP.symlink(actual, linked);
        for (const overrideDir of [NodePath.join(homeDir, "missing"), linked, linked + "/"]) {
          assert.deepEqual(
            await resolveSuperwhisperRoot({ platform: "darwin", homeDir, overrideDir }),
            {
              status: "missing",
              recordingsDir: null,
              overrideDir,
              candidates: [overrideDir],
              message: "The configured Superwhisper recordings folder is unavailable.",
            },
          );
        }
      }),
  );

  it.effect.each(["superwhisper", "Documents/superwhisper"])(
    "discovers the sole root under %s",
    (parent) =>
      withHome(async (homeDir) => {
        const recordingsDir = NodePath.join(homeDir, parent, "recordings");
        await NodeFSP.mkdir(recordingsDir, { recursive: true });
        assert.deepEqual(
          await resolveSuperwhisperRoot({ platform: "darwin", homeDir, overrideDir: " " }),
          {
            status: "ready",
            recordingsDir,
            overrideDir: null,
            candidates: [recordingsDir],
            message: null,
          },
        );
      }),
  );

  it.effect.each([
    { name: "with neither default folder", defaults: [] },
    { name: "with both default folders", defaults: ["superwhisper", "Documents/superwhisper"] },
  ])("uses Superwhisper's selected parent $name", ({ defaults }) =>
    withHome(async (homeDir) => {
      const parent = NodePath.join(homeDir, "External Dictation");
      const recordingsDir = NodePath.join(parent, "superwhisper", "recordings");
      for (const path of [
        recordingsDir,
        ...defaults.map((dir) => NodePath.join(homeDir, dir, "recordings")),
      ]) {
        await NodeFSP.mkdir(path, { recursive: true });
      }
      assert.deepEqual(
        await resolveSuperwhisperRoot({
          platform: "darwin",
          homeDir,
          readAppFolderDirectory: async () => parent,
        }),
        {
          status: "ready",
          recordingsDir,
          overrideDir: null,
          candidates: [recordingsDir],
          message: null,
        },
      );
    }),
  );

  it.effect("reports a missing selected folder even when a default folder exists", () =>
    withHome(async (homeDir) => {
      await NodeFSP.mkdir(NodePath.join(homeDir, "superwhisper", "recordings"), {
        recursive: true,
      });
      const parent = NodePath.join(homeDir, "Moved");
      const expected = NodePath.join(parent, "superwhisper", "recordings");
      const resolution = await resolveSuperwhisperRoot({
        platform: "darwin",
        homeDir,
        readAppFolderDirectory: async () => parent,
      });
      assert.include(resolution, { status: "missing", recordingsDir: null });
      assert.deepEqual(resolution.candidates, [expected]);
      assert.include(resolution.message ?? "", expected);
    }),
  );

  it.effect.each([
    { name: "keeps a usable override", overrideExists: true },
    { name: "recovers from an unavailable override", overrideExists: false },
  ])("$name when Superwhisper has a usable app folder", ({ overrideExists }) =>
    withHome(async (homeDir) => {
      const overrideDir = NodePath.join(homeDir, "override");
      const parent = NodePath.join(homeDir, "Moved");
      const appRecordingsDir = NodePath.join(parent, "superwhisper", "recordings");
      await NodeFSP.mkdir(appRecordingsDir, { recursive: true });
      if (overrideExists) await NodeFSP.mkdir(overrideDir);
      let reads = 0;
      const recordingsDir = overrideExists ? overrideDir : appRecordingsDir;
      assert.deepEqual(
        await resolveSuperwhisperRoot({
          platform: "darwin",
          homeDir,
          overrideDir,
          readAppFolderDirectory: async () => {
            reads++;
            return parent;
          },
        }),
        { status: "ready", recordingsDir, overrideDir, candidates: [recordingsDir], message: null },
      );
      assert.strictEqual(reads, 1);
    }),
  );

  it.effect.each([
    { name: "is unset", readAppFolderDirectory: async () => null },
    { name: "is empty", readAppFolderDirectory: async () => "" },
    { name: "is relative", readAppFolderDirectory: async () => "relative/path" },
    {
      name: "cannot be read",
      readAppFolderDirectory: async () => {
        throw new Error("Preference read failed");
      },
    },
    {
      name: "times out",
      readAppFolderDirectory: async () => {
        throw Object.assign(new Error("Preference read timed out"), {
          killed: true,
          signal: "SIGTERM",
        });
      },
    },
  ])(
    "keeps default and override discovery when the preference $name",
    ({ readAppFolderDirectory }) =>
      withHome(async (homeDir) => {
        const recordingsDir = NodePath.join(homeDir, "superwhisper", "recordings");
        const overrideDir = NodePath.join(homeDir, "unavailable");
        await NodeFSP.mkdir(recordingsDir, { recursive: true });
        const options = { platform: "darwin", homeDir, readAppFolderDirectory };
        assert.include(await resolveSuperwhisperRoot(options), { status: "ready", recordingsDir });
        assert.deepEqual(await resolveSuperwhisperRoot({ ...options, overrideDir }), {
          status: "missing",
          recordingsDir: null,
          overrideDir,
          candidates: [overrideDir],
          message: "The configured Superwhisper recordings folder is unavailable.",
        });
      }),
  );

  it.effect(
    "reports missing, ignores a symlink candidate, and holds two real roots as ambiguous",
    () =>
      withHome(async (homeDir) => {
        const direct = NodePath.join(homeDir, "superwhisper", "recordings");
        const documents = NodePath.join(homeDir, "Documents", "superwhisper", "recordings");
        const resolve = () => resolveSuperwhisperRoot({ platform: "darwin", homeDir });
        assert.deepEqual(await resolve(), {
          status: "missing",
          recordingsDir: null,
          overrideDir: null,
          candidates: [],
          message: "No Superwhisper recordings folder was found.",
        });
        await NodeFSP.mkdir(NodePath.dirname(documents), { recursive: true });
        await NodeFSP.mkdir(NodePath.dirname(direct));
        await NodeFSP.symlink(documents, direct);
        await NodeFSP.mkdir(documents);
        assert.strictEqual((await resolve()).recordingsDir, documents);
        await NodeFSP.unlink(direct);
        await NodeFSP.mkdir(direct);
        assert.deepEqual(await resolve(), {
          status: "ambiguous",
          recordingsDir: null,
          overrideDir: null,
          candidates: [direct, documents],
          message:
            "Multiple Superwhisper recording folders exist. In Superwhisper, choose the folder again under Settings → Advanced → Other → App folder location.",
        });
      }),
  );

  it.effect("returns unsupported on other platforms", () =>
    withHome(async (homeDir) => {
      let reads = 0;
      assert.deepEqual(
        await resolveSuperwhisperRoot({
          platform: "linux",
          homeDir,
          overrideDir: " unchanged ",
          readAppFolderDirectory: async () => {
            reads++;
            return homeDir;
          },
        }),
        {
          status: "unsupported",
          recordingsDir: null,
          overrideDir: " unchanged ",
          candidates: [],
          message: "Superwhisper recording capture is only available on macOS.",
        },
      );
      assert.strictEqual(reads, 0);
    }),
  );

  it.effect("reads bounded regular JSON files keyed by normalized mode name and key", () =>
    withHome(async (homeDir) => {
      const recordingsDir = NodePath.join(homeDir, "recordings");
      const modes = NodePath.join(homeDir, "modes");
      await NodeFSP.mkdir(recordingsDir);
      await NodeFSP.mkdir(modes);
      await NodeFSP.writeFile(
        NodePath.join(modes, "voice.json"),
        JSON.stringify({ name: " Voice ", key: "VOICE_KEY", languageModelID: " " }),
      );
      await NodeFSP.writeFile(
        NodePath.join(modes, "formatted.json"),
        JSON.stringify({ name: "Meeting", key: "Meeting-Notes", languageModelId: " model " }),
      );
      await NodeFSP.writeFile(
        NodePath.join(modes, "uppercase.json"),
        JSON.stringify({ key: "Special", languageModelID: "model" }),
      );
      await NodeFSP.writeFile(NodePath.join(modes, "partial.json"), "{");
      await NodeFSP.writeFile(
        NodePath.join(modes, "large.json"),
        JSON.stringify({ key: "large", extra: "x".repeat(256 * 1024) }),
      );
      const external = NodePath.join(homeDir, "external.json");
      await NodeFSP.writeFile(external, '{"key":"external","languageModelID":"model"}');
      await NodeFSP.symlink(external, NodePath.join(modes, "linked.json"));
      await NodeFSP.mkdir(NodePath.join(modes, "directory.json"));
      assert.deepEqual(
        await readSuperwhisperModeHints(recordingsDir),
        new Map([
          ["meeting", true],
          ["meeting-notes", true],
          ["special", true],
          ["voice", false],
          ["voice_key", false],
        ]),
      );
    }),
  );

  it.effect("ignores an entirely symlinked modes directory", () =>
    withHome(async (homeDir) => {
      const recordingsDir = NodePath.join(homeDir, "recordings");
      const external = NodePath.join(homeDir, "external");
      await NodeFSP.mkdir(recordingsDir);
      await NodeFSP.mkdir(external);
      await NodeFSP.writeFile(
        NodePath.join(external, "mode.json"),
        '{"name":"format","languageModelID":"model"}',
      );
      await NodeFSP.symlink(external, NodePath.join(homeDir, "modes"));
      assert.deepEqual(await readSuperwhisperModeHints(recordingsDir), new Map());
      assert.deepEqual(await readSuperwhisperModeHintsWithStats(recordingsDir), {
        hints: new Map(),
        cacheable: false,
        dirStat: null,
        files: [],
      });
    }),
  );

  it.effect(
    "returns cacheable descriptor-verified stats only when every mode JSON entry is clean",
    () =>
      withHome(async (homeDir) => {
        const recordingsDir = NodePath.join(homeDir, "recordings");
        const modes = NodePath.join(homeDir, "modes");
        await NodeFSP.mkdir(recordingsDir);
        await NodeFSP.mkdir(modes);
        const voicePath = NodePath.join(modes, "voice.json");
        await NodeFSP.writeFile(
          voicePath,
          JSON.stringify({ name: "Voice", key: "voice", languageModelID: "" }),
        );
        const clean = await readSuperwhisperModeHintsWithStats(recordingsDir);
        assert.isTrue(clean.cacheable);
        assert.deepEqual(clean.dirStat, statTuple(await NodeFSP.lstat(modes)));
        assert.deepEqual(clean.files, [
          { name: "voice.json", stat: statTuple(await NodeFSP.lstat(voicePath)) },
        ]);
        assert.deepEqual(clean.hints, new Map([["voice", false]]));

        // Partial mid-write JSON keeps valid hints from sibling files but marks the read non-cacheable.
        const partialPath = NodePath.join(modes, "partial.json");
        await NodeFSP.writeFile(partialPath, '{"name":"Custom"');
        const partial = await readSuperwhisperModeHintsWithStats(recordingsDir);
        assert.isFalse(partial.cacheable);
        assert.isNull(partial.dirStat);
        assert.deepEqual(partial.files, []);
        assert.deepEqual(partial.hints, new Map([["voice", false]]));

        // Non-object JSON is also non-cacheable.
        await NodeFSP.writeFile(partialPath, "[]");
        const arrayJson = await readSuperwhisperModeHintsWithStats(recordingsDir);
        assert.isFalse(arrayJson.cacheable);
        assert.isNull(arrayJson.dirStat);
        assert.deepEqual(arrayJson.files, []);

        // Replacing partial.json with valid JSON restores cacheability.
        await NodeFSP.writeFile(
          partialPath,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "claude" }),
        );
        const healed = await readSuperwhisperModeHintsWithStats(recordingsDir);
        assert.isTrue(healed.cacheable);
        assert.deepEqual(healed.dirStat, statTuple(await NodeFSP.lstat(modes)));
        assert.deepEqual(healed.files, [
          { name: "partial.json", stat: statTuple(await NodeFSP.lstat(partialPath)) },
          { name: "voice.json", stat: statTuple(await NodeFSP.lstat(voicePath)) },
        ]);
        assert.deepEqual(
          healed.hints,
          new Map([
            ["custom", true],
            ["voice", false],
          ]),
        );
      }),
  );
});
