import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { readSuperwhisperModeHints, resolveSuperwhisperRoot } from "./rootResolver.ts";

const withHome = (run: (homeDir: string) => Promise<void>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-root-" });
    yield* Effect.promise(() => run(homeDir));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("Superwhisper root and mode discovery", () => {
  it.effect("uses a trimmed explicit override even when an automatic root exists", () =>
    withHome(async (homeDir) => {
      const overrideDir = path.join(homeDir, "custom");
      await mkdir(path.join(homeDir, "superwhisper", "recordings"), { recursive: true });
      await mkdir(overrideDir);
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
        const actual = path.join(homeDir, "superwhisper", "recordings");
        await mkdir(actual, { recursive: true });
        const linked = path.join(homeDir, "linked");
        await symlink(actual, linked);
        for (const overrideDir of [path.join(homeDir, "missing"), linked, linked + "/"]) {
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
        const recordingsDir = path.join(homeDir, parent, "recordings");
        await mkdir(recordingsDir, { recursive: true });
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

  it.effect(
    "reports missing, ignores a symlink candidate, and holds two real roots as ambiguous",
    () =>
      withHome(async (homeDir) => {
        const direct = path.join(homeDir, "superwhisper", "recordings");
        const documents = path.join(homeDir, "Documents", "superwhisper", "recordings");
        const resolve = () => resolveSuperwhisperRoot({ platform: "darwin", homeDir });
        assert.deepEqual(await resolve(), {
          status: "missing",
          recordingsDir: null,
          overrideDir: null,
          candidates: [],
          message: "No Superwhisper recordings folder was found.",
        });
        await mkdir(path.dirname(documents), { recursive: true });
        await mkdir(path.dirname(direct));
        await symlink(documents, direct);
        await mkdir(documents);
        assert.strictEqual((await resolve()).recordingsDir, documents);
        await unlink(direct);
        await mkdir(direct);
        assert.deepEqual(await resolve(), {
          status: "ambiguous",
          recordingsDir: null,
          overrideDir: null,
          candidates: [direct, documents],
          message:
            "Multiple Superwhisper recording folders exist. Configure an explicit recordings folder override.",
        });
      }),
  );

  it.effect("returns unsupported on other platforms", () =>
    withHome(async (homeDir) => {
      assert.deepEqual(
        await resolveSuperwhisperRoot({
          platform: "linux",
          homeDir,
          overrideDir: " unchanged ",
        }),
        {
          status: "unsupported",
          recordingsDir: null,
          overrideDir: " unchanged ",
          candidates: [],
          message: "Superwhisper recording capture is only available on macOS.",
        },
      );
    }),
  );

  it.effect("reads bounded regular JSON files keyed by normalized mode name and key", () =>
    withHome(async (homeDir) => {
      const recordingsDir = path.join(homeDir, "recordings");
      const modes = path.join(homeDir, "modes");
      await mkdir(recordingsDir);
      await mkdir(modes);
      await writeFile(
        path.join(modes, "voice.json"),
        JSON.stringify({ name: " Voice ", key: "VOICE_KEY", languageModelID: " " }),
      );
      await writeFile(
        path.join(modes, "formatted.json"),
        JSON.stringify({ name: "Meeting", key: "Meeting-Notes", languageModelId: " model " }),
      );
      await writeFile(
        path.join(modes, "uppercase.json"),
        JSON.stringify({ key: "Special", languageModelID: "model" }),
      );
      await writeFile(path.join(modes, "partial.json"), "{");
      await writeFile(
        path.join(modes, "large.json"),
        JSON.stringify({ key: "large", extra: "x".repeat(256 * 1024) }),
      );
      const external = path.join(homeDir, "external.json");
      await writeFile(external, '{"key":"external","languageModelID":"model"}');
      await symlink(external, path.join(modes, "linked.json"));
      await mkdir(path.join(modes, "directory.json"));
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
      const recordingsDir = path.join(homeDir, "recordings");
      const external = path.join(homeDir, "external");
      await mkdir(recordingsDir);
      await mkdir(external);
      await writeFile(
        path.join(external, "mode.json"),
        '{"name":"format","languageModelID":"model"}',
      );
      await symlink(external, path.join(homeDir, "modes"));
      assert.deepEqual(await readSuperwhisperModeHints(recordingsDir), new Map());
    }),
  );
});
