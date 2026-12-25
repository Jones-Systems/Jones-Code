/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// oxlint-disable effecttsgo/node-builtin-import -- The synthetic recordings use real inode and birth-time metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SuperwhisperEvent, SuperwhisperTarget } from "@t3tools/contracts/jones/superwhisper";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { makeDesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";
import * as MetaParser from "./metaParser.ts";
import { wav } from "./superwhisperTestFiles.ts";

const thread = (threadId: string): SuperwhisperTarget => ({
  kind: "thread",
  environmentId: EnvironmentId.make("test-environment"),
  threadId,
});
const draft = (draftId: string): SuperwhisperTarget => ({ kind: "draft", draftId });

async function folderTime(path: string) {
  const stats = await NodeFSP.stat(path);
  return stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs;
}

const fixture = Effect.fnUntraced(function* (
  options: Partial<Parameters<typeof makeDesktopSuperwhisperService>[0]> = {},
  settings: Layer.Layer<DesktopAppSettings.DesktopAppSettings> = DesktopAppSettings.layerTest(),
) {
  const fs = yield* FileSystem.FileSystem;
  const homeDir =
    options.homeDir ??
    (yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-service-" }));
  const dir = NodePath.join(homeDir, "superwhisper", "recordings");
  yield* Effect.promise(() => NodeFSP.mkdir(dir, { recursive: true }));

  let time = 0;
  let wallBase = yield* Effect.promise(() => folderTime(dir));
  let wallOffset = 1_000;
  const events: SuperwhisperEvent[] = [];
  const changes = yield* Queue.unbounded<SuperwhisperEvent>();
  let notifyWatcher: (() => void) | undefined;
  const watches: string[] = [];
  const closed: string[] = [];
  const service = yield* makeDesktopSuperwhisperService({
    platform: "darwin",
    homeDir,
    nowMonotonicMs: () => time,
    nowWallIso: () => DateTime.formatIso(DateTime.makeUnsafe(wallBase + wallOffset)),
    pollIntervalMs: 0,
    watcherFactory: (directory, onChange) => {
      watches.push(directory);
      notifyWatcher = onChange;
      return {
        close: () => {
          notifyWatcher = undefined;
          closed.push(directory);
        },
      };
    },
    ...options,
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        settings,
        Layer.mock(DesktopWindow.DesktopWindow, {
          dispatchSuperwhisperEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
              Queue.offerUnsafe(changes, event);
            }),
        }),
      ),
    ),
  );

  const replaceMeta = (id: string, metadata: Record<string, unknown>) =>
    Effect.promise(async () => {
      const temporary = NodePath.join(dir, id, "meta.tmp");
      const bytes = JSON.stringify(metadata);
      await NodeFSP.writeFile(temporary, bytes);
      await NodeFSP.rename(temporary, NodePath.join(dir, id, "meta.json"));
      return bytes;
    });
  const writeFolder = (id: string, metadata?: Record<string, unknown>) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        const folder = NodePath.join(dir, id);
        await NodeFSP.mkdir(folder);
        // The service compares its injected wall clock to the filesystem's birth time.
        wallBase = await folderTime(folder);
        await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wave");
      });
      if (metadata !== undefined) yield* replaceMeta(id, metadata);
    });

  const writeAudio = (id: string, seconds: number, writtenAfterMs: number, live = false) =>
    Effect.promise(async () => {
      const folder = NodePath.join(dir, id);
      await NodeFSP.mkdir(folder, { recursive: true });
      const birth = await folderTime(folder);
      wallBase = birth;
      // Date the file before a scan can see it.
      const temporary = NodePath.join(dir, `.${id}.wav`);
      await NodeFSP.writeFile(temporary, wav(seconds, live));
      const written = (birth + writtenAfterMs) / 1_000;
      await NodeFSP.utimes(temporary, written, written);
      await NodeFSP.rename(temporary, NodePath.join(folder, "output.wav"));
    });
  const finishWith =
    (write: (id: string, seconds: number) => Effect.Effect<void>) =>
    (id: string, seconds: number, transcript?: string | Record<string, unknown>) =>
      Effect.gen(function* () {
        yield* write(id, seconds);
        if (transcript === undefined) return;
        yield* replaceMeta(
          id,
          typeof transcript === "string"
            ? { rawResult: transcript, modeName: "Voice", duration: seconds * 1_000 }
            : transcript,
        );
      });

  return {
    service,
    changes,
    /** A dictation that is still being recorded. */
    record: (id: string, seconds: number) => writeAudio(id, seconds, seconds * 1_000 + 300, true),
    /** A dictation that has stopped: its audio takes as long to write as it took to say. */
    speak: finishWith((id, seconds) => writeAudio(id, seconds, seconds * 1_000 + 300)),
    /** A finished file given to Superwhisper, which copies all of it at once. */
    importAudio: finishWith((id, seconds) => writeAudio(id, seconds, 500)),
    notify: () => notifyWatcher?.(),
    homeDir,
    dir,
    events,
    watches,
    closed,
    writeFolder,
    replaceMeta,
    jumpWall: (ms: number) => {
      wallOffset += ms;
    },
    grow: (id: string) =>
      Effect.promise(() => NodeFSP.appendFile(NodePath.join(dir, id, "output.wav"), "more")),
    /** Lets time pass while the app keeps scanning. */
    tick: Effect.fnUntraced(function* (ms = 0) {
      for (let left = ms; left > 5_000; left -= 5_000) {
        time += 5_000;
        yield* service.scanNow;
      }
      time += ms > 5_000 ? ms % 5_000 || 5_000 : ms;
      yield* service.scanNow;
    }),
    /** Lets time pass without any scan until the computer wakes. */
    sleep: (ms: number) =>
      Effect.sync(() => {
        time += ms;
        wallOffset += ms;
      }).pipe(Effect.andThen(service.scanNow)),
    /** Binds new recordings, sees their finished files, then sees them unchanged. */
    settle: service.scanNow.pipe(
      Effect.andThen(service.scanNow),
      Effect.andThen(
        Effect.suspend(() => {
          time += 500;
          return service.scanNow;
        }),
      ),
    ),
    deliveries: () =>
      events.flatMap((event) =>
        event.type === "delivery-ready"
          ? [[event.delivery.target, event.delivery.text] as const]
          : [],
      ),
  };
});

const withFs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("DesktopSuperwhisperService", () => {
  it.effect.each(["cancel", "timeout"] as const)(
    "releases a stalled setup on %s without watching or sending and allows a retry",
    (action) =>
      withFs(
        Effect.gen(function* () {
          let stalled = true;
          const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
            get: Effect.suspend(() =>
              stalled ? Effect.never : Effect.succeed(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS),
            ),
          });
          const { service, changes, watches } = yield* fixture({}, settings);
          const target = thread("slow-setup");
          const request = yield* service.arm({ target }).pipe(Effect.forkChild);
          const started = yield* Queue.take(changes);
          if (started.type !== "arm-updated")
            return yield* Effect.die("Expected a cancellable arm");
          const { armId } = started.arm;
          if (action === "cancel") {
            assert.isTrue((yield* service.cancel({ armId })).cancelled);
          } else {
            yield* TestClock.adjust(120_000);
          }
          const ended = yield* Fiber.join(request);
          assert.include(ended, { armId, state: action === "cancel" ? "cancelled" : "held" });
          assert.deepEqual(yield* Queue.take(changes), { type: "arm-ended", arm: ended });
          assert.deepEqual(watches, []);
          assert.deepEqual(yield* service.listActiveArms, []);
          assert.deepEqual(yield* service.listPendingDeliveries, []);

          stalled = false;
          const retry = yield* service.arm({ target });
          assert.equal(retry.state, "armed");
          assert.notEqual(retry.armId, armId);
          assert.lengthOf(watches, 1);
        }),
      ),
  );

  it.effect.each([
    { name: "with usable word timing", end: 0.2, timed: true },
    { name: "without unusable word timing", end: Number.NaN, timed: false },
  ])("delivers a question's recording $name", ({ end, timed }) =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, tick } = yield* fixture();
        const target: SuperwhisperTarget = {
          kind: "question",
          environmentId: EnvironmentId.make("test-environment"),
          threadId: "asks",
          requestId: "request",
          questionId: "first",
        };
        assert.isTrue((yield* service.getStatus).questionTargets);
        yield* service.arm({ target });
        yield* writeFolder("answers", {
          rawResult: "blue",
          llmResult: "Blue.",
          modeName: "Voice",
          duration: 250,
          segments: [{ text: "blue", start: 0.05, end }],
        });
        yield* tick();
        yield* tick();
        yield* tick(500);
        yield* tick(500);
        const [delivery] = yield* service.listPendingDeliveries;
        assert.include(delivery, { text: "Blue.", rawText: "blue" });
        assert.deepEqual(delivery?.target, target);
        assert.isNumber(delivery?.recordingEndedAtMs);
        assert.deepEqual(
          delivery?.timeline?.segments,
          timed ? [{ text: "blue", startMs: 50, endMs: 200 }] : undefined,
        );
      }),
    ),
  );

  it.effect(
    "excludes a recording finished five seconds earlier and delivers the next new folder once",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, writeFolder, tick, events, watches, closed, jumpWall } =
            yield* fixture();
          yield* writeFolder("existing", { rawResult: "old transcription", modeName: "Voice" });
          // The synthetic wall clock sees the just-created folder as five seconds old.
          jumpWall(4_000);
          const arm = yield* service.arm({ target: draft("first") });
          assert.equal(arm.state, "armed");
          assert.deepEqual(watches, [dir]);
          assert.deepEqual(yield* service.listPendingDeliveries, []);

          yield* writeFolder("fresh", {
            rawResult: "new transcription",
            modeName: "Voice",
            duration: 6_420,
          });
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "fresh");
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.state, "stabilizing");
          yield* tick(500);
          yield* tick(500);
          const [delivery] = yield* service.listPendingDeliveries;
          assert.include(delivery, {
            folderId: "fresh",
            text: "new transcription",
            rawText: "new transcription",
            durationMs: 6_420,
            usedLlmResult: false,
          });
          assert.deepEqual(closed, [dir]);
          assert.equal(events.filter((event) => event.type === "delivery-ready").length, 1);
          assert.notInclude(JSON.stringify(yield* service.getStatus), "transcription");
        }),
      ),
  );

  it.effect("binds one recent incomplete folder immediately and reuses the same target arm", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, watches } = yield* fixture();
        yield* writeFolder("recording");
        const input = { target: thread("same"), modeProfile: "raw" } as const;
        const [arm, duplicate] = yield* Effect.all([service.arm(input), service.arm(input)], {
          concurrency: "unbounded",
        });
        assert.include(arm, { state: "bound", boundFolderId: "recording" });
        assert.deepEqual(duplicate, arm);
        assert.lengthOf(watches, 1);
      }),
    ),
  );

  it.effect("skips archived folders without opening files or polling their old contents", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, jumpWall, tick, grow } = yield* fixture();
        const ids = ["1000000000", "1000000000000", "archive", ".hidden"];
        for (const id of ids) yield* writeFolder(id, { rawResult: "" });
        jumpWall(3_700_000);
        using stats = vi.spyOn(MetaParser, "readPathStats");
        using reads = vi.spyOn(MetaParser, "readRecordingFiles");
        const arm = yield* service.arm({ target: draft("archive") });
        assert.equal(arm.state, "armed");
        for (const id of ids) yield* grow(id);
        yield* tick(250);
        yield* tick(250);
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        const folderStats = stats.mock.calls
          .map(([path]) => path)
          .filter((path) => NodePath.dirname(path) === dir);
        // Arming looks for a running recording, then notes what is already there.
        assert.deepEqual(folderStats, [
          NodePath.join(dir, "archive"),
          NodePath.join(dir, "archive"),
        ]);
        assert.equal(reads.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("allows five minutes of timestamp skew and uses the configured directory age", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, jumpWall } = yield* fixture({
          baselineLookbackMs: 10_000,
        });
        const birth = yield* Effect.promise(() => folderTime(dir));
        const id = String(Math.floor((birth - 120_000) / 1_000));
        yield* writeFolder(id);
        const active = yield* service.arm({ target: draft("recent") });
        assert.include(active, { state: "bound", boundFolderId: id });
        yield* service.cancel({ armId: active.armId });
        jumpWall(30_000);
        const waiting = yield* service.arm({ target: draft("older") });
        assert.equal(waiting.state, "armed");
      }),
    ),
  );

  it.effect("claims a recording completed during setup without a watcher hint or timer", () =>
    withFs(
      Effect.gen(function* () {
        const resume = yield* Deferred.make<void>();
        const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
          get: Deferred.await(resume).pipe(Effect.as(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS)),
        });
        const { service, changes, writeFolder, jumpWall, tick } = yield* fixture({}, settings);
        // Make the filesystem birth time strictly later even on coarse clocks.
        jumpWall(-2_000);
        const request = yield* service.arm({ target: draft("during") }).pipe(Effect.forkChild);
        const started = yield* Queue.take(changes);
        assert.equal(started.type === "arm-updated" && started.arm.state, "armed");
        yield* writeFolder("during", { rawResult: "finished during setup", modeName: "Voice" });
        yield* Deferred.succeed(resume, undefined);
        const arm = yield* Fiber.join(request);
        const bound = yield* Queue.take(changes);
        assert.include(bound.type === "arm-updated" ? bound.arm : null, {
          armId: arm.armId,
          state: "bound",
          boundFolderId: "during",
        });
        yield* tick();
        yield* tick(500);
        assert.include((yield* service.listPendingDeliveries)[0], {
          folderId: "during",
          text: "finished during setup",
        });
      }),
    ),
  );

  it.effect("claims an existing recording whose metadata completes during setup", () =>
    withFs(
      Effect.gen(function* () {
        const resume = yield* Deferred.make<void>();
        const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
          get: Deferred.await(resume).pipe(Effect.as(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS)),
        });
        const { service, dir, changes, writeFolder, replaceMeta, tick } = yield* fixture(
          {},
          settings,
        );
        yield* writeFolder("existing", { rawResult: "" });
        const request = yield* service.arm({ target: draft("during") }).pipe(Effect.forkChild);
        const started = yield* Queue.take(changes);
        if (started.type !== "arm-updated") return yield* Effect.die("Expected an armed target");
        yield* replaceMeta("existing", { rawResult: "finished during setup", modeName: "Voice" });
        const written = (Date.parse(started.arm.armedAt) + 2_000) / 1_000;
        yield* Effect.promise(() =>
          NodeFSP.utimes(NodePath.join(dir, "existing", "meta.json"), written, written),
        );
        yield* Deferred.succeed(resume, undefined);
        const arm = yield* Fiber.join(request);
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.include((yield* service.listPendingDeliveries)[0], {
          armId: arm.armId,
          folderId: "existing",
          text: "finished during setup",
        });
      }),
    ),
  );

  it.effect("ignores a completed folder born within the arm's fractional millisecond", () =>
    withFs(
      Effect.gen(function* () {
        const armedAt = "2026-12-13T18:39:44.123Z";
        const fractional = Date.parse(armedAt) + 0.7;
        const { service, dir, writeFolder, tick } = yield* fixture({ nowWallIso: () => armedAt });
        yield* writeFolder("existing", { rawResult: "old", modeName: "Voice" });
        const readStats = MetaParser.readPathStats;
        using _stats = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
          const result = await readStats(path);
          if (path === NodePath.join(dir, "existing") && result.kind === "ready") {
            result.stats.birthtimeMs = fractional;
          }
          return result;
        });
        const readFiles = MetaParser.readRecordingFiles;
        using _files = vi
          .spyOn(MetaParser, "readRecordingFiles")
          .mockImplementation(async (path) => ({
            ...(await readFiles(path)),
            metaMtimeMs: fractional,
          }));
        yield* service.arm({ target: draft("same-ms") });
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
    ),
  );

  it.effect.each([
    { action: "appears", ageMs: 30_000, atOnce: true },
    { action: "changes", ageMs: 30_000, atOnce: true },
    { action: "appears", ageMs: 700_000, atOnce: false },
    { action: "changes", ageMs: 700_000, atOnce: false },
  ])(
    "binds a WAV written $ageMs ms ago at once ($atOnce) or when only its metadata $action",
    ({ action, ageMs, atOnce }) =>
      withFs(
        Effect.gen(function* () {
          const { service, writeFolder, jumpWall, tick, replaceMeta } = yield* fixture();
          yield* writeFolder("audio", action === "appears" ? undefined : { rawResult: "" });
          jumpWall(ageMs);
          const arm = yield* service.arm({ target: draft(action), modeProfile: "raw" });
          const expected = atOnce
            ? ({ state: "bound", boundFolderId: "audio" } as const)
            : ({ state: "armed", boundFolderId: null } as const);
          assert.include(arm, expected);
          yield* tick(250);
          assert.include((yield* service.listActiveArms)[0], expected);
          yield* replaceMeta("audio", { rawResult: "cloud result", duration: 81_399.8 });
          yield* tick(250);
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "audio");
          yield* tick();
          yield* tick(500);
          assert.include((yield* service.listPendingDeliveries)[0], {
            text: "cloud result",
            durationMs: 81_400,
          });
        }),
      ),
  );

  it.effect("binds an empty new folder before the first flush and waits for stable metadata", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, tick, replaceMeta, events } = yield* fixture();
        const arm = yield* service.arm({ target: draft("empty"), modeProfile: "raw" });
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(dir, ".hidden"));
          await NodeFSP.symlink(NodePath.join(dir, ".hidden"), NodePath.join(dir, "link"));
        });
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        const folder = NodePath.join(dir, "new");
        yield* Effect.promise(() => NodeFSP.mkdir(folder));
        yield* tick();
        assert.include((yield* service.listActiveArms)[0], {
          armId: arm.armId,
          state: "bound",
          boundFolderId: "new",
        });
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wav"));
        yield* tick(15_000);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        yield* replaceMeta("new", { rawResult: "speech" });
        yield* tick(2_000);
        yield* tick(499);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        yield* tick(1);
        assert.deepEqual(
          events.flatMap((event) => (event.type === "arm-updated" ? [event.arm.state] : [])),
          ["armed", "bound", "stabilizing", "delivering"],
        );
        assert.include((yield* service.listPendingDeliveries)[0], { text: "speech" });
      }),
    ),
  );

  it.effect("re-arms after an empty folder disappears without replaying a past recording", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick, events } = yield* fixture();
        yield* writeFolder("past", { rawResult: "old speech" });
        const arm = yield* service.arm({ target: draft("retry"), modeProfile: "raw" });
        const ghost = NodePath.join(dir, "ghost");
        yield* Effect.promise(() => NodeFSP.mkdir(ghost));
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "ghost");

        yield* Effect.promise(() => NodeFSP.rm(ghost, { recursive: true }));
        yield* tick();
        assert.deepEqual(events.at(-1), { type: "arm-updated", arm });
        yield* tick();
        yield* tick(500);
        assert.deepEqual(yield* service.listActiveArms, [arm]);
        assert.deepEqual(yield* service.listPendingDeliveries, []);

        yield* writeFolder("real", { rawResult: "new speech" });
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.include((yield* service.listPendingDeliveries)[0], {
          armId: arm.armId,
          folderId: "real",
          text: "new speech",
        });
        assert.isFalse(events.some((event) => event.type === "arm-ended"));
      }),
    ),
  );

  it.effect.each(["new", "progressed"] as const)(
    "switches directly from an empty folder to a %s recording",
    (source) =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, writeFolder, replaceMeta, tick, events, jumpWall } =
            yield* fixture();
          if (source === "progressed") {
            yield* writeFolder("real");
            jumpWall(700_000);
          }
          const arm = yield* service.arm({ target: draft(source), modeProfile: "raw" });
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "ghost")));
          yield* tick();
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "another-empty")));
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "ghost");

          const metadata = { rawResult: "actual speech" };
          if (source === "new") yield* writeFolder("real", metadata);
          else yield* replaceMeta("real", metadata);
          yield* tick(23);
          assert.deepEqual(
            events.map((event) =>
              event.type === "arm-updated" ? event.arm.boundFolderId : event.type,
            ),
            [null, "ghost", "real"],
          );
          yield* tick();
          yield* tick(500);
          assert.include((yield* service.listPendingDeliveries)[0], {
            armId: arm.armId,
            folderId: "real",
            text: "actual speech",
          });
        }),
      ),
  );

  it.effect("keeps the original folder if its first WAV arrives during the search", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick } = yield* fixture();
        yield* service.arm({ target: draft("first-write") });
        const original = NodePath.join(dir, "original");
        yield* Effect.promise(() => NodeFSP.mkdir(original));
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "original");

        yield* writeFolder("other");
        const readFiles = MetaParser.readRecordingFiles;
        let flushed = false;
        using _files = vi
          .spyOn(MetaParser, "readRecordingFiles")
          .mockImplementation(async (path) => {
            if (path === NodePath.join(dir, "other")) {
              await NodeFSP.writeFile(NodePath.join(original, "output.wav"), "wave");
              flushed = true;
            }
            return readFiles(path);
          });
        yield* tick();
        assert.isTrue(flushed);
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "original");
      }),
    ),
  );

  it.effect("preserves FIFO while an empty claim is pending and releases it on rebind", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, replaceMeta, tick } = yield* fixture();
        const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty")));
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty");
        yield* writeFolder("live");
        const second = yield* service.arm({ target: thread("second"), modeProfile: "raw" });
        assert.equal(second.state, "armed");
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "live");

        yield* replaceMeta("live", { rawResult: "first speech" });
        yield* replaceMeta("empty", { rawResult: "second speech" });
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.deepEqual(
          (yield* service.listPendingDeliveries).map(({ armId, folderId }) => [armId, folderId]),
          [
            [first.armId, "live"],
            [second.armId, "empty"],
          ],
        );
      }),
    ),
  );

  it.effect(
    "preserves FIFO when a second empty folder appears while an earlier claim is empty",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, replaceMeta, tick } = yield* fixture();
          const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty-a")));
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty-a");

          const second = yield* service.arm({ target: thread("second"), modeProfile: "raw" });
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty-b")));
          yield* tick();
          assert.deepEqual(
            (yield* service.listActiveArms).map(({ armId, boundFolderId }) => [
              armId,
              boundFolderId,
            ]),
            [
              [first.armId, "empty-a"],
              [second.armId, null],
            ],
          );

          yield* Effect.promise(() =>
            NodeFSP.rm(NodePath.join(dir, "empty-a"), { recursive: true }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(dir, "empty-b", "output.wav"), "wave"),
          );
          yield* replaceMeta("empty-b", { rawResult: "for first" });
          yield* tick();
          yield* tick();
          yield* tick(500);
          assert.deepEqual(
            (yield* service.listPendingDeliveries).map(({ armId, folderId, text }) => [
              armId,
              folderId,
              text,
            ]),
            [[first.armId, "empty-b", "for first"]],
          );
          assert.equal((yield* service.listActiveArms)[1]?.state, "armed");
        }),
      ),
  );

  it.effect.each(["before write", "after write"] as const)(
    "excludes a cancelled provisional folder from waiting arms (%s)",
    (timing) =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, replaceMeta, tick } = yield* fixture();
          const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
          const cancelledDir = NodePath.join(dir, "cancelled-empty");
          yield* Effect.promise(() => NodeFSP.mkdir(cancelledDir));
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "cancelled-empty");

          const second = yield* service.arm({ target: thread("second"), modeProfile: "raw" });
          const populate = Effect.gen(function* () {
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(cancelledDir, "output.wav"), "wave"),
            );
            yield* replaceMeta("cancelled-empty", { rawResult: "cancelled speech" });
          });
          if (timing === "after write") yield* populate;
          assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);
          if (timing === "before write") yield* populate;
          yield* tick();
          yield* tick();
          yield* tick(500);
          assert.deepEqual(yield* service.listPendingDeliveries, []);
          assert.deepEqual(
            (yield* service.listActiveArms).map(({ armId, state, boundFolderId }) => [
              armId,
              state,
              boundFolderId,
            ]),
            [[second.armId, "armed", null]],
          );
        }),
      ),
  );

  it.effect.each(["surviving empty", "late disappearance"] as const)(
    "enforces the start deadline on a provisional empty folder (%s)",
    (scenario) =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, writeFolder, tick, events } = yield* fixture({
            armStartTimeoutMs: 5_000,
          });
          yield* service.arm({ target: draft("deadline"), modeProfile: "raw" });
          const emptyDir = NodePath.join(dir, "empty");
          yield* Effect.promise(() => NodeFSP.mkdir(emptyDir));
          yield* tick(1_000);
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty");

          if (scenario === "surviving empty") {
            yield* writeFolder("late", { rawResult: "too late" });
            yield* tick(4_000);
          } else {
            yield* writeFolder("late", { rawResult: "too late" });
            const readFiles = MetaParser.readRecordingFiles;
            let removed = false;
            using _files = vi
              .spyOn(MetaParser, "readRecordingFiles")
              .mockImplementation(async (path) => {
                if (path === NodePath.join(dir, "late") && !removed) {
                  removed = true;
                  await NodeFSP.rm(emptyDir, { recursive: true });
                }
                return readFiles(path);
              });
            yield* tick(3_999);
            assert.isTrue(removed);
            assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "late");
            return;
          }
          const ended = events.at(-1);
          assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
            state: "expired",
            reason: "No Superwhisper recording started before the arm timed out.",
          });
          assert.deepEqual(yield* service.listActiveArms, []);
          assert.deepEqual(yield* service.listPendingDeliveries, []);
        }),
      ),
  );

  it.effect(
    "expires instead of rebinding when a provisional folder disappears after the deadline",
    () =>
      withFs(
        Effect.gen(function* () {
          let now = 0;
          const { service, dir, writeFolder, events } = yield* fixture({
            nowMonotonicMs: () => now,
            armStartTimeoutMs: 5_000,
          });
          yield* service.arm({ target: draft("late-rm"), modeProfile: "raw" });
          const emptyDir = NodePath.join(dir, "empty");
          yield* Effect.promise(() => NodeFSP.mkdir(emptyDir));
          now = 1_000;
          yield* service.scanNow;
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty");

          yield* writeFolder("late", { rawResult: "too late" });
          const readFiles = MetaParser.readRecordingFiles;
          let removed = false;
          using _files = vi
            .spyOn(MetaParser, "readRecordingFiles")
            .mockImplementation(async (path) => {
              if (path === NodePath.join(dir, "late") && !removed) {
                removed = true;
                now = 5_000;
                await NodeFSP.rm(emptyDir, { recursive: true });
              }
              return readFiles(path);
            });
          now = 4_999;
          yield* service.scanNow;
          assert.isTrue(removed);
          const ended = events.at(-1);
          assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
            state: "expired",
            reason: "No Superwhisper recording started before the arm timed out.",
          });
          assert.deepEqual(yield* service.listActiveArms, []);
        }),
      ),
  );

  it.effect("does not commit a provisional empty folder on a transient metadata stat failure", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, tick, events } = yield* fixture();
        yield* service.arm({ target: draft("transient-empty"), modeProfile: "raw" });
        const emptyDir = NodePath.join(dir, "empty");
        yield* Effect.promise(() => NodeFSP.mkdir(emptyDir));
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty");

        const readFiles = MetaParser.readRecordingFiles;
        using _files = vi
          .spyOn(MetaParser, "readRecordingFiles")
          .mockImplementationOnce(async (path) => ({
            ...(await readFiles(path)),
            kind: "transient",
            hasRecordingFiles: false,
            bothMissing: false,
            metaObserved: false,
          }));
        yield* tick();
        yield* Effect.promise(() => NodeFSP.rm(emptyDir, { recursive: true }));
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        assert.isFalse(events.some((event) => event.type === "arm-ended"));
      }),
    ),
  );

  it.effect.each(["invalid meta symlink", "unrelated file"] as const)(
    "holds a provisional empty folder when an %s appears",
    (kind) =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, writeFolder, tick, events } = yield* fixture();
          yield* service.arm({ target: draft(kind), modeProfile: "raw" });
          const emptyDir = NodePath.join(dir, "empty");
          yield* Effect.promise(() => NodeFSP.mkdir(emptyDir));
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "empty");

          yield* writeFolder("other", { rawResult: "unrelated" });
          if (kind === "invalid meta symlink") {
            yield* Effect.promise(() =>
              NodeFSP.symlink(
                NodePath.join(dir, "other", "meta.json"),
                NodePath.join(emptyDir, "meta.json"),
              ),
            );
          } else {
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(emptyDir, "notes.txt"), "unrelated"),
            );
          }
          yield* tick();
          const ended = events.at(-1);
          assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
            state: "held",
            reason: "The bound Superwhisper recording folder disappeared or changed.",
          });
          assert.deepEqual(yield* service.listActiveArms, []);
          assert.deepEqual(yield* service.listPendingDeliveries, []);
        }),
      ),
  );

  it.effect(
    "retries instead of holding when output.wav arrives during the provisional empty check",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, replaceMeta, tick, events } = yield* fixture();
          const arm = yield* service.arm({ target: draft("toctou"), modeProfile: "raw" });
          const raceDir = NodePath.join(dir, "race");
          yield* Effect.promise(() => NodeFSP.mkdir(raceDir));
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "race");

          const readFiles = MetaParser.readRecordingFiles;
          let raced = false;
          using _files = vi
            .spyOn(MetaParser, "readRecordingFiles")
            .mockImplementation(async (path) => {
              const result = await readFiles(path);
              if (path === raceDir && !raced) {
                raced = true;
                await NodeFSP.writeFile(NodePath.join(raceDir, "output.wav"), "wave");
              }
              return result;
            });
          yield* tick();
          assert.isTrue(raced);
          assert.isFalse(events.some((event) => event.type === "arm-ended"));
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "race");

          yield* replaceMeta("race", { rawResult: "captured" });
          yield* tick();
          yield* tick(500);
          assert.include((yield* service.listPendingDeliveries)[0], {
            armId: arm.armId,
            folderId: "race",
            text: "captured",
          });
        }),
      ),
  );

  it.effect(
    "delivers a finished empty recording instead of stalling and excludes prior empty ones",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, writeFolder, tick, jumpWall } = yield* fixture();
          yield* writeFolder("prior-empty", {
            modeName: "Custom",
            languageModelName: "Sonnet 5.5",
            duration: 17_538,
            processingTime: 20_466,
            rawResult: "",
            result: "",
          });
          jumpWall(5_000);
          const arm = yield* service.arm({ target: draft("empty-done"), modeProfile: "auto" });
          assert.equal(arm.state, "armed");
          yield* tick();
          assert.equal((yield* service.listActiveArms)[0]?.state, "armed");

          yield* writeFolder("current-empty", {
            modeName: "Custom",
            languageModelName: "Sonnet 5.5",
            duration: 17_538,
            processingTime: 20_466,
            rawResult: "",
            result: "",
          });
          yield* tick();
          yield* tick();
          yield* tick(500);
          assert.include((yield* service.listPendingDeliveries)[0], {
            armId: arm.armId,
            folderId: "current-empty",
            text: "",
            rawText: "",
            durationMs: 17_538,
          });
        }),
      ),
  );

  it.effect("delivers delayed Superwhisper 2.18.5 Voice to text files in auto mode", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, tick, replaceMeta } = yield* fixture();
        const modes = NodePath.resolve(dir, "..", "modes");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(modes);
          await NodeFSP.writeFile(
            NodePath.join(modes, "voice to text.json"),
            '{"name":"Voice to text","key":"voice-to-text","languageModelID":""}',
          );
        });
        const arm = yield* service.arm({ target: draft("scribe"), modeProfile: "auto" });
        const folder = NodePath.join(dir, "scribe");
        yield* Effect.promise(() => NodeFSP.mkdir(folder));
        yield* tick();
        assert.include((yield* service.listActiveArms)[0], {
          state: "bound",
          boundFolderId: "scribe",
          modeProfile: "auto",
        });
        yield* tick(6_420);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wav"));
        yield* tick(780);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        yield* replaceMeta("scribe", {
          modeName: "Voice to text",
          modelName: "Scribe (Cloud)",
          languageModelName: "",
          duration: 6_420,
          processingTime: 780,
          rawResult: "spoken words",
          result: "Spoken words.",
        });
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "stabilizing");
        yield* tick(499);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        yield* tick(1);
        assert.include((yield* service.listPendingDeliveries)[0], {
          armId: arm.armId,
          folderId: "scribe",
          modeName: "Voice to text",
          text: "Spoken words.",
          rawText: "spoken words",
          durationMs: 6_420,
          usedLlmResult: false,
        });
      }),
    ),
  );

  it.effect("does not deliver a completed recording after a transient baseline read", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick } = yield* fixture();
        yield* writeFolder("existing", { rawResult: "old transcript", modeName: "Voice" });
        const readStats = MetaParser.readPathStats;
        let attempts = 0;
        using _stats = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
          if (path === NodePath.join(dir, "existing") && ++attempts <= 2) {
            return { kind: "transient" };
          }
          return readStats(path);
        });
        yield* service.arm({ target: draft("retry") });
        yield* tick();
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.isAbove(attempts, 2);
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
    ),
  );

  it.effect("retries a transient directory observation during setup", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, replaceMeta, tick } = yield* fixture();
        yield* writeFolder("retry");
        const readStats = MetaParser.readPathStats;
        let interrupted = false;
        using _stats = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
          if (!interrupted && path === NodePath.join(dir, "retry")) {
            interrupted = true;
            return { kind: "transient" };
          }
          return readStats(path);
        });
        const arm = yield* service.arm({ target: draft("retry"), modeProfile: "raw" });
        assert.isTrue(interrupted);
        assert.equal(arm.state, "armed");
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        yield* replaceMeta("retry", { rawResult: "recovered" });
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.include((yield* service.listPendingDeliveries)[0], {
          folderId: "retry",
          text: "recovered",
        });
      }),
    ),
  );

  it.effect(
    "prefers the only growing WAV among incomplete recordings over a new empty folder",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, writeFolder, grow, tick } = yield* fixture();
          yield* writeFolder("one");
          yield* writeFolder("two");
          assert.equal((yield* service.arm({ target: draft("waiting") })).state, "armed");
          yield* tick(250);
          assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty")));
          yield* grow("two");
          yield* tick(250);
          assert.include((yield* service.listActiveArms)[0], {
            state: "bound",
            boundFolderId: "two",
          });
        }),
      ),
  );

  it.effect("requires fresh unique progress after two baseline recordings change together", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, grow, replaceMeta, tick } = yield* fixture();
        yield* writeFolder("one");
        yield* writeFolder("two");
        yield* service.arm({ target: draft("ambiguous") });
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        yield* grow("one");
        yield* replaceMeta("two", { rawResult: "" });
        yield* tick(250);
        yield* tick(250);
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");

        // A same-size atomic WAV replacement changes its inode even on coarse clocks.
        yield* Effect.promise(async () => {
          const replacement = NodePath.join(dir, "two", "replacement.wav");
          await NodeFSP.writeFile(replacement, "next");
          await NodeFSP.rename(replacement, NodePath.join(dir, "two", "output.wav"));
        });
        yield* tick(250);
        assert.include((yield* service.listActiveArms)[0], {
          state: "bound",
          boundFolderId: "two",
        });
      }),
    ),
  );

  it.effect("waits for LLM output and restarts stability on both metadata and WAV changes", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, replaceMeta, grow, tick, events } = yield* fixture();
        const rawResult = "private spoken words";
        const llmResult = "private formatted words";
        yield* writeFolder("formatted", { rawResult });
        const arm = yield* service.arm({ target: draft("formatted"), modeProfile: "formatted" });
        yield* tick(1_000);
        assert.equal((yield* service.listActiveArms)[0]?.state, "bound");
        assert.deepEqual(yield* service.listPendingDeliveries, []);

        const metadata = { rawResult, llmResult, modeName: "Custom", languageModelName: "Model" };
        const bytes = yield* replaceMeta("formatted", metadata);
        yield* tick();
        assert.include((yield* service.listActiveArms)[0], {
          state: "stabilizing",
          modeName: "Custom",
          languageModelName: "Model",
        });
        yield* tick(499);
        assert.deepEqual(yield* service.listPendingDeliveries, []);

        yield* grow("formatted");
        yield* tick(1);
        yield* tick(499);
        assert.deepEqual(yield* service.listPendingDeliveries, []);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "formatted", "meta.json"), bytes + "\n"),
        );
        yield* tick(1);
        yield* tick(499);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        yield* tick(1);
        const metaSha256 = NodeCrypto.createHash("sha256")
          .update(bytes + "\n")
          .digest("hex");
        const deliveryId = NodeCrypto.createHash("sha256")
          .update(`${arm.armId}:formatted:${metaSha256}`)
          .digest("hex")
          .slice(0, 24);
        assert.include((yield* service.listPendingDeliveries)[0], {
          deliveryId,
          text: llmResult,
          rawText: rawResult,
          usedLlmResult: true,
        });
        const status = JSON.stringify({
          status: yield* service.getStatus,
          events: events.filter((event) => event.type !== "delivery-ready"),
        });
        assert.notInclude(status, rawResult);
        assert.notInclude(status, llmResult);
      }),
    ),
  );

  it.effect(
    "claims new recordings FIFO and never passes the released claim to another waiting arm",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, writeFolder, tick, watches } = yield* fixture();
          const a = yield* service.arm({ target: thread("a"), modeProfile: "raw" });
          const b = yield* service.arm({ target: thread("b"), modeProfile: "raw" });
          yield* tick();
          assert.isTrue((yield* service.listActiveArms).every((arm) => arm.state === "armed"));
          yield* writeFolder("first", { rawResult: "first thread speech" });
          yield* tick();
          const active = yield* service.listActiveArms;
          assert.include(active[0], { armId: a.armId, boundFolderId: "first", state: "bound" });
          assert.include(active[1], { armId: b.armId, boundFolderId: null, state: "armed" });

          yield* tick();
          yield* tick(500);
          const delivery = (yield* service.listPendingDeliveries)[0];
          if (!delivery) return yield* Effect.die("Expected delivery");
          assert.deepEqual(
            yield* service.acknowledgeDelivery({
              armId: a.armId,
              deliveryId: delivery.deliveryId,
            }),
            { acknowledged: true },
          );
          yield* tick(250);
          assert.include((yield* service.listActiveArms)[0], { armId: b.armId, state: "armed" });
          yield* writeFolder("second", { rawResult: "second thread speech" });
          yield* tick();
          assert.include((yield* service.listActiveArms)[0], {
            armId: b.armId,
            boundFolderId: "second",
          });
          assert.lengthOf(watches, 1);
        }),
      ),
  );

  it.effect("reserves a recent live folder for the earlier waiting arm before the next scan", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, tick } = yield* fixture();
        const a = yield* service.arm({ target: thread("a") });
        yield* tick();
        yield* writeFolder("live");
        const b = yield* service.arm({ target: thread("b") });
        assert.equal(b.state, "armed");
        yield* tick();
        const active = yield* service.listActiveArms;
        assert.include(active[0], { armId: a.armId, state: "bound", boundFolderId: "live" });
        assert.include(active[1], { armId: b.armId, state: "armed", boundFolderId: null });
      }),
    ),
  );

  it.effect("ignores unrelated files and prefers a new recording over an empty folder", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick } = yield* fixture();
        yield* service.arm({ target: draft("recording") });
        yield* tick();
        yield* Effect.promise(async () => {
          const unrelated = NodePath.join(dir, "documents");
          await NodeFSP.mkdir(unrelated);
          await NodeFSP.writeFile(NodePath.join(unrelated, "notes.txt"), "notes");
        });
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty")));
        yield* writeFolder("recording");
        yield* tick();
        assert.include((yield* service.listActiveArms)[0], {
          state: "bound",
          boundFolderId: "recording",
        });
      }),
    ),
  );

  it.effect("keeps two concurrent bindings and their deliveries on distinct targets", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, tick } = yield* fixture();
        const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
        const second = yield* service.arm({ target: draft("second"), modeProfile: "raw" });
        yield* writeFolder("first", { rawResult: "first speech" });
        yield* tick();
        yield* writeFolder("second", { rawResult: "second speech" });
        yield* tick();
        assert.deepEqual(
          (yield* service.listActiveArms).map(({ armId, boundFolderId }) => ({
            armId,
            boundFolderId,
          })),
          [
            { armId: first.armId, boundFolderId: "first" },
            { armId: second.armId, boundFolderId: "second" },
          ],
        );
        yield* tick();
        yield* tick(500);
        const deliveries = yield* service.listPendingDeliveries;
        assert.deepEqual(
          deliveries.map(({ target, text }) => ({ target, text })),
          [
            { target: first.target, text: "first speech" },
            { target: second.target, text: "second speech" },
          ],
        );
      }),
    ),
  );

  it.effect("turns a native watcher hint into a scoped scan", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, changes, notify } = yield* fixture();
        const arm = yield* service.arm({ target: draft("watcher") });
        yield* Queue.take(changes);
        yield* service.scanNow;
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
        yield* writeFolder("watcher");
        notify();
        const event = yield* Queue.take(changes);
        assert.include(event.type === "arm-updated" ? event.arm : null, {
          armId: arm.armId,
          state: "bound",
          boundFolderId: "watcher",
        });
      }),
    ),
  );

  it.effect("keeps scans available when the native watcher could not start", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, tick } = yield* fixture({
          watcherFactory: () => {
            throw new Error("watch unavailable");
          },
        });
        const arm = yield* service.arm({ target: draft("fallback"), modeProfile: "raw" });
        assert.equal(arm.state, "armed");
        yield* writeFolder("fallback", { rawResult: "spoken" });
        yield* tick();
        yield* tick();
        yield* tick(500);
        assert.include((yield* service.listPendingDeliveries)[0], {
          armId: arm.armId,
          text: "spoken",
        });
      }),
    ),
  );

  it.effect("holds an initially empty folder on symlink even when another one is available", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick, events } = yield* fixture();
        yield* service.arm({ target: draft("lost"), modeProfile: "raw" });
        const folder = NodePath.join(dir, "initial");
        yield* Effect.promise(() => NodeFSP.mkdir(folder));
        yield* tick();
        const [bound] = yield* service.listActiveArms;
        if (!bound) return yield* Effect.die("Expected bound arm");
        assert.include(bound, { state: "bound", boundFolderId: "initial" });
        yield* writeFolder("other", { rawResult: "unrelated" });
        yield* Effect.promise(async () => {
          await NodeFSP.rm(folder, { recursive: true });
          await NodeFSP.symlink(NodePath.join(dir, "other"), folder);
        });
        yield* tick();
        assert.deepEqual(events.at(-1), {
          type: "arm-ended",
          arm: {
            ...bound,
            state: "held",
            reason: "The bound Superwhisper recording folder disappeared or changed.",
          },
        });
        assert.deepEqual(yield* service.listActiveArms, []);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "keeps its turn when its recording is deleted %s being transcribed, and reports a lost folder",
    (when) =>
      withFs(
        Effect.gen(function* () {
          const { service, dir, homeDir, record, speak, tick, settle, deliveries, events } =
            yield* fixture();
          const a = thread("a");
          const b = thread("b");
          const first = yield* service.arm({ target: a });
          yield* service.arm({ target: b });
          yield* tick(110_000);
          if (when === "before") yield* record("cancelled", 20);
          else yield* speak("cancelled", 20);
          yield* tick(30_000);
          yield* Effect.promise(() =>
            NodeFSP.rm(NodePath.join(dir, "cancelled"), { recursive: true }),
          );
          yield* tick();
          assert.deepEqual(events.at(-1), { type: "arm-updated", arm: first });
          // It has as long to start again as a new capture.
          yield* tick(119_999);
          assert.deepEqual(yield* armStates(service), [
            ["armed", null],
            ["armed", null],
          ]);
          yield* speak("redo", 20, "redo");
          yield* settle;
          yield* speak("two", 20, "two");
          yield* settle;
          assert.deepEqual(deliveries(), [
            [a, "redo"],
            [b, "two"],
          ]);

          const lost = yield* service.arm({ target: thread("lost") });
          yield* record("lost", 20);
          yield* tick();
          yield* Effect.promise(() =>
            NodeFSP.rename(NodePath.join(homeDir, "superwhisper"), NodePath.join(homeDir, "gone")),
          );
          yield* tick();
          const ended = events.at(-1);
          assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
            armId: lost.armId,
            state: "held",
            reason: "The bound Superwhisper recording folder disappeared or changed.",
          });
        }),
      ),
  );

  it.effect("holds a bound folder replaced by a symlink before reading its contents", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, tick, events } = yield* fixture();
        yield* writeFolder("recording");
        yield* service.arm({ target: draft("lost") });
        yield* writeFolder("unrelated", { rawResult: "private" });
        yield* Effect.promise(async () => {
          await NodeFSP.rename(NodePath.join(dir, "recording"), NodePath.join(dir, "renamed"));
          await NodeFSP.symlink(NodePath.join(dir, "unrelated"), NodePath.join(dir, "recording"));
        });
        yield* tick(250);
        assert.equal(events.at(-1)?.type, "arm-ended");
        assert.notInclude(JSON.stringify(events), "private");
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
    ),
  );

  it.effect(
    "expires a waiting arm by monotonic start time even when the wall clock moves backward",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, tick, events, jumpWall, dir, closed } = yield* fixture();
          yield* service.arm({ target: draft("idle") });
          jumpWall(-600_000);
          yield* tick(119_999);
          assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
          yield* tick(1);
          const ended = events.at(-1);
          assert.equal(ended?.type === "arm-ended" ? ended.arm.state : null, "expired");
          assert.deepEqual(closed, [dir]);
        }),
      ),
  );

  it.effect.each([
    { doing: "being recorded", seconds: 20, live: true, limitMs: 600_000 },
    { doing: "being transcribed", seconds: 20, live: false, limitMs: 120_000 },
    { doing: "being transcribed after 20 min", seconds: 1_200, live: false, limitMs: 240_000 },
  ])("expires a recording $doing after $limitMs ms without a write", ({ seconds, live, limitMs }) =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, record, speak, jumpWall, tick, events } = yield* fixture();
        yield* live ? record("stalled", seconds) : speak("stalled", seconds);
        jumpWall(seconds * 1_000);
        const arm = yield* service.arm({ target: draft("stalled") });
        assert.equal(arm.boundFolderId, "stalled");
        yield* tick(limitMs - 1);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "stalled", "meta.json"), '{"rawResult":'),
        );
        yield* tick();
        yield* tick(limitMs - 1);
        assert.equal((yield* service.listActiveArms)[0]?.state, "bound");
        yield* tick(1);
        const ended = events.at(-1);
        assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
          state: "expired",
          reason: "The bound Superwhisper recording stopped making progress.",
        });
      }),
    ),
  );

  it.effect("keeps a recording for as long as it grows and expires it once it hangs", () =>
    withFs(
      Effect.gen(function* () {
        const { service, record, tick, events } = yield* fixture();
        yield* record("long", 1);
        yield* service.arm({ target: draft("long") });
        for (let seconds = 100; seconds <= 1_500; seconds += 100) {
          yield* record("long", seconds);
          yield* tick(100_000);
          assert.equal((yield* service.listActiveArms)[0]?.state, "bound");
        }
        // The last write was seen 5 s into the last 100 s.
        yield* tick(504_999);
        assert.equal((yield* service.listActiveArms)[0]?.state, "bound");
        yield* tick(1);
        const ended = events.at(-1);
        assert.include(ended?.type === "arm-ended" ? ended.arm : null, {
          state: "expired",
          reason: "The bound Superwhisper recording stopped making progress.",
        });
        assert.deepEqual(yield* service.listActiveArms, []);
      }),
    ),
  );

  it.effect(
    "cancels before delivery or while pending and acknowledges only a matching delivery",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, writeFolder, tick, events } = yield* fixture();
          const cancelled = yield* service.arm({ target: draft("cancel"), modeProfile: "raw" });
          yield* writeFolder("cancelled", { rawResult: "cancelled speech" });
          yield* tick();
          yield* tick();
          assert.isTrue((yield* service.cancel({ armId: cancelled.armId })).cancelled);
          yield* tick(500);
          assert.deepEqual(yield* service.listPendingDeliveries, []);
          assert.notInclude(JSON.stringify(events), "cancelled speech");

          for (const id of ["pending-cancel", "pending-ack"]) {
            const arm = yield* service.arm({ target: draft(id), modeProfile: "raw" });
            yield* writeFolder(id, { rawResult: "speech" });
            yield* tick();
            yield* tick();
            yield* tick(500);
            const [delivery] = yield* service.listPendingDeliveries;
            if (!delivery) return yield* Effect.die("Expected pending delivery");
            assert.deepEqual(
              yield* service.acknowledgeDelivery({ armId: arm.armId, deliveryId: "wrong" }),
              { acknowledged: false },
            );
            const input = { armId: arm.armId, deliveryId: delivery.deliveryId };
            if (id === "pending-cancel") {
              assert.isTrue((yield* service.cancel(input)).cancelled);
              assert.deepEqual(yield* service.acknowledgeDelivery(input), { acknowledged: false });
            } else {
              assert.deepEqual(yield* service.acknowledgeDelivery(input), { acknowledged: true });
              assert.deepEqual(yield* service.acknowledgeDelivery(input), { acknowledged: false });
            }
            const ended = events.at(-1);
            assert.equal(
              ended?.type === "arm-ended" ? ended.arm.state : null,
              id === "pending-cancel" ? "cancelled" : "delivered",
            );
            yield* tick(500);
            assert.deepEqual(yield* service.listPendingDeliveries, []);
            assert.deepEqual(yield* service.listActiveArms, []);
          }
          assert.lengthOf(
            events.filter((event) => event.type === "delivery-ready"),
            2,
          );
        }),
      ),
  );

  it.effect("holds unsupported or missing roots, persists a trimmed override and clears it", () =>
    withFs(
      Effect.gen(function* () {
        const unsupported = yield* fixture({ platform: "linux" });
        assert.isFalse((yield* unsupported.service.getStatus).supported);
        assert.equal((yield* unsupported.service.arm({ target: draft("linux") })).state, "held");
        assert.deepEqual(unsupported.watches, []);
        assert.equal(unsupported.events.at(-1)?.type, "arm-ended");

        const { service, dir, watches } = yield* fixture();
        assert.equal(
          (yield* service.setRootOverride({ recordingsDir: ` ${dir}/missing ` })).status,
          "missing",
        );
        const held = yield* service.arm({ target: draft("missing") });
        assert.include(held, {
          state: "held",
          reason: "The configured Superwhisper recordings folder is unavailable.",
        });
        assert.deepEqual(watches, []);
        const override = yield* service.setRootOverride({ recordingsDir: ` ${dir} ` });
        assert.equal(override.overrideDir, dir);
        assert.deepEqual((yield* service.getStatus).root, override);
        const cleared = yield* service.setRootOverride({ recordingsDir: null });
        assert.include(cleared, { status: "ready", overrideDir: null, recordingsDir: dir });
        assert.deepEqual((yield* service.getStatus).root, cleared);
      }),
    ),
  );

  it.effect(
    "never re-binds a cancelled recent recording to a newly armed thread while it keeps processing",
    () =>
      withFs(
        Effect.gen(function* () {
          const { service, writeFolder, replaceMeta, tick } = yield* fixture();
          const first = yield* service.arm({ target: thread("first"), modeProfile: "formatted" });
          yield* writeFolder("recent-cancelled", { rawResult: "first thread speech" });
          yield* tick();
          assert.include((yield* service.listActiveArms)[0], {
            armId: first.armId,
            state: "bound",
            boundFolderId: "recent-cancelled",
          });
          assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);

          const second = yield* service.arm({ target: thread("second"), modeProfile: "formatted" });
          assert.equal(second.state, "armed");
          assert.isNull(second.boundFolderId);
          yield* replaceMeta("recent-cancelled", {
            rawResult: "first thread speech",
            llmResult: "First thread speech.",
          });
          yield* tick();
          yield* tick(500);
          assert.deepEqual(yield* service.listPendingDeliveries, []);
          assert.include((yield* service.listActiveArms)[0], {
            armId: second.armId,
            state: "armed",
            boundFolderId: null,
          });

          yield* writeFolder("fresh-second", {
            rawResult: "second thread speech",
            llmResult: "Second thread speech.",
          });
          yield* tick();
          yield* tick();
          yield* tick(500);
          assert.include((yield* service.listPendingDeliveries)[0], {
            armId: second.armId,
            folderId: "fresh-second",
            text: "Second thread speech.",
          });
        }),
      ),
  );

  it.effect(
    "persists consumed recordings and lastAutoSent across restarts and ignores corrupt ledgers",
    () =>
      withFs(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const sharedHome = yield* fs.makeTempDirectoryScoped({
            prefix: "jones-superwhisper-ledger-",
          });
          const stateFilePath = NodePath.join(sharedHome, "state", "superwhisper-consumed.json");
          const recordingsDir = NodePath.join(sharedHome, "superwhisper", "recordings");
          yield* Effect.promise(() => NodeFSP.mkdir(recordingsDir, { recursive: true }));

          const makeService = Effect.fnUntraced(function* () {
            let time = 0;
            const wallBase = yield* Effect.promise(() => folderTime(recordingsDir));
            const service = yield* makeDesktopSuperwhisperService({
              platform: "darwin",
              homeDir: sharedHome,
              stateFilePath,
              nowMonotonicMs: () => time,
              nowWallIso: () => DateTime.formatIso(DateTime.makeUnsafe(wallBase + 1_000 + time)),
              pollIntervalMs: 0,
              watcherFactory: () => ({ close: () => undefined }),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  DesktopAppSettings.layerTest(),
                  Layer.mock(DesktopWindow.DesktopWindow, {
                    dispatchSuperwhisperEvent: () => Effect.void,
                  }),
                ),
              ),
            );
            const tick = (ms = 0) =>
              Effect.suspend(() => {
                time += ms;
                return service.scanNow;
              });
            return { service, tick };
          });

          const deliveredId = yield* Effect.scoped(
            Effect.gen(function* () {
              const { service, tick } = yield* makeService();
              const arm = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
              const folder = NodePath.join(recordingsDir, "sent-once");
              yield* Effect.promise(async () => {
                await NodeFSP.mkdir(folder);
                await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wave");
                await NodeFSP.writeFile(
                  NodePath.join(folder, "meta.json"),
                  JSON.stringify({ rawResult: "spoken once" }),
                );
              });
              yield* tick();
              yield* tick();
              yield* tick(500);
              const [delivery] = yield* service.listPendingDeliveries;
              if (!delivery) return yield* Effect.die("Expected pending delivery");
              assert.deepEqual(
                yield* service.acknowledgeDelivery({
                  armId: arm.armId,
                  deliveryId: delivery.deliveryId,
                }),
                { acknowledged: true },
              );
              return delivery.folderId;
            }),
          );
          assert.equal(deliveredId, "sent-once");

          const persisted = JSON.parse(
            yield* Effect.promise(() => NodeFSP.readFile(stateFilePath, "utf8")),
          ) as {
            version: number;
            lastAutoSent: { folderId: string; consumedAt: string; outcome: string } | null;
          };
          assert.equal(persisted.version, 1);
          assert.equal(persisted.lastAutoSent?.folderId, "sent-once");
          assert.equal(persisted.lastAutoSent?.outcome, "delivered");
          assert.isString(persisted.lastAutoSent?.consumedAt);

          yield* Effect.scoped(
            Effect.gen(function* () {
              const { service, tick } = yield* makeService();
              const arm = yield* service.arm({
                target: thread("second"),
                modeProfile: "formatted",
              });
              assert.equal(arm.state, "armed");
              assert.isNull(arm.boundFolderId);
              yield* Effect.promise(() =>
                NodeFSP.writeFile(
                  NodePath.join(recordingsDir, "sent-once", "meta.json"),
                  JSON.stringify({ rawResult: "spoken once", llmResult: "Spoken once." }),
                ),
              );
              yield* tick();
              yield* tick(500);
              assert.deepEqual(yield* service.listPendingDeliveries, []);
              assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
            }),
          );

          yield* Effect.promise(() => NodeFSP.writeFile(stateFilePath, "{corrupt json", "utf8"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { service, tick } = yield* makeService();
              const arm = yield* service.arm({ target: thread("recovered"), modeProfile: "raw" });
              const folder = NodePath.join(recordingsDir, "after-corrupt");
              yield* Effect.promise(async () => {
                await NodeFSP.mkdir(folder);
                await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wave");
                await NodeFSP.writeFile(
                  NodePath.join(folder, "meta.json"),
                  JSON.stringify({ rawResult: "fresh after corrupt" }),
                );
              });
              yield* tick();
              yield* tick();
              yield* tick(500);
              assert.include((yield* service.listPendingDeliveries)[0], {
                armId: arm.armId,
                folderId: "after-corrupt",
                text: "fresh after corrupt",
              });
            }),
          );
        }),
      ),
  );

  const detects = (service: Effect.Success<ReturnType<typeof fixture>>["service"]) =>
    Effect.map(service.detectRecording, ({ available }) => available);

  it.effect("detects a recording from its empty folder until an abandoned one goes stale", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, watches, jumpWall } = yield* fixture();
        assert.isFalse(yield* detects(service));
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "started")));
        assert.isTrue(yield* detects(service));
        jumpWall(60_000);
        assert.isFalse(yield* detects(service));
        assert.deepEqual(watches, []);
        assert.deepEqual(yield* service.listActiveArms, []);
      }),
    ),
  );

  it.effect("detects a long recording whether or not its WAV keeps changing", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, jumpWall } = yield* fixture();
        yield* writeFolder("long");
        jumpWall(540_000);
        assert.isTrue(yield* detects(service));
        const started = yield* Effect.promise(() => folderTime(NodePath.join(dir, "long")));
        const written = (started + 540_000) / 1_000;
        yield* Effect.promise(() =>
          NodeFSP.utimes(NodePath.join(dir, "long", "output.wav"), written, written),
        );
        jumpWall(540_000);
        assert.isTrue(yield* detects(service));
        jumpWall(120_000);
        assert.isFalse(yield* detects(service));
      }),
    ),
  );

  it.effect("detects transcription but not a finished recording", () =>
    withFs(
      Effect.gen(function* () {
        const { service, writeFolder, replaceMeta, jumpWall } = yield* fixture();
        yield* writeFolder("dictated", { rawResult: "", modeName: "Default" });
        assert.isTrue(yield* detects(service));
        yield* replaceMeta("dictated", {
          rawResult: "awaiting formatting",
          modeName: "Default",
          languageModelName: "Synthetic model",
        });
        assert.isTrue(yield* detects(service));
        // The recording has stopped, so formatting that never arrives does not hold Enter for long.
        jumpWall(180_000);
        assert.isFalse(yield* detects(service));
        jumpWall(-180_000);
        yield* replaceMeta("dictated", { rawResult: "done", modeName: "Voice" });
        assert.isFalse(yield* detects(service));
      }),
    ),
  );

  it.effect("ignores an unfinished folder once a newer recording exists", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, writeFolder, jumpWall } = yield* fixture();
        yield* writeFolder("abandoned");
        jumpWall(180_000);
        assert.isTrue(yield* detects(service));
        // Repeat until the filesystem clock orders the two folders.
        const birth = (id: string) => Effect.promise(() => folderTime(NodePath.join(dir, id)));
        const abandoned = yield* birth("abandoned");
        for (let index = 0; ; index += 1) {
          yield* writeFolder(`newer-${index}`, { rawResult: "done", modeName: "Voice" });
          if ((yield* birth(`newer-${index}`)) > abandoned) break;
        }
        assert.isFalse(yield* detects(service));
      }),
    ),
  );

  it.effect("offers a running recording that another capture awaits or holds, until it ends", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, record, speak, replaceMeta, importAudio, tick, settle } =
          yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        assert.isFalse(yield* detects(service));
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "one")));
        assert.isTrue(yield* detects(service));
        yield* tick();
        assert.deepEqual(yield* armStates(service), [["bound", "one"]]);
        assert.isTrue(yield* detects(service));
        yield* record("one", 300);
        yield* tick();
        assert.isTrue(yield* detects(service));
        yield* speak("one", 300);
        yield* tick();
        assert.isTrue(yield* detects(service));

        yield* replaceMeta("one", { rawResult: "first pass", modeName: "Voice" });
        yield* settle;
        assert.deepEqual(yield* armStates(service), [["stabilizing", "one"]]);
        assert.isFalse(yield* detects(service));
        yield* importAudio("again", 300);
        yield* tick();
        assert.isFalse(yield* detects(service));

        yield* record("two", 20);
        const bound = yield* service.arm({ target: thread("b") });
        assert.equal(bound.boundFolderId, "two");
        assert.isTrue(yield* detects(service));
        // The owner cancelled this capture, so the recording belongs to nobody.
        yield* service.cancel({ armId: bound.armId });
        assert.isFalse(yield* detects(service));
      }),
    ),
  );

  const ready = { autoRetranscribe: Effect.succeed("ready" as const) };
  const armStates = (service: Effect.Success<ReturnType<typeof fixture>>["service"]) =>
    Effect.map(service.listActiveArms, (arms) =>
      arms.map(({ state, boundFolderId }) => [state, boundFolderId]),
    );

  it.effect.each(["before", "after"] as const)(
    "sends a retried recording and the next one to their own threads, retried %s it",
    (order) =>
      withFs(
        Effect.gen(function* () {
          const { service, record, speak, importAudio, replaceMeta, tick, settle, deliveries } =
            yield* fixture(ready);
          const a = thread("a");
          const b = thread("b");
          yield* service.arm({ target: a });
          yield* speak("one", 300);
          yield* tick();
          yield* service.arm({ target: b });
          yield* replaceMeta("one", { rawResult: "one, first pass", modeName: "Voice" });
          yield* settle;
          assert.deepEqual(yield* armStates(service), [
            ["stabilizing", "one"],
            ["armed", null],
          ]);
          assert.deepEqual(deliveries(), []);

          if (order === "before") {
            yield* tick(40_000);
            yield* importAudio("one-again", 300, "one, final");
            yield* settle;
            assert.deepEqual(deliveries(), [[a, "one, final"]]);
            yield* speak("two", 20, "two");
            yield* settle;
            assert.deepEqual(deliveries(), [
              [a, "one, final"],
              [b, "two"],
            ]);
          } else {
            yield* record("two", 15);
            yield* tick(30_000);
            assert.deepEqual((yield* armStates(service))[1], ["bound", "two"]);
            // Superwhisper is busy, so the retry is still to come after far more than its grace.
            yield* tick(100_000);
            yield* speak("two", 130);
            yield* tick(100_000);
            yield* replaceMeta("two", { rawResult: "two", modeName: "Voice" });
            yield* settle;
            assert.deepEqual(deliveries(), [[b, "two"]]);
            yield* tick(40_000);
            yield* importAudio("one-again", 300);
            yield* tick();
            yield* tick(60_000);
            yield* replaceMeta("one-again", { rawResult: "one, final", modeName: "Voice" });
            yield* settle;
            assert.deepEqual(deliveries(), [
              [b, "two"],
              [a, "one, final"],
            ]);
          }
          yield* tick(500);
          assert.lengthOf(deliveries(), 2);
        }),
      ),
  );

  it.effect.each([
    { name: "a retry", seconds: 300 },
    { name: "a short Jarvis clip", seconds: 5 },
  ])("never captures $name for a waiting arm", ({ seconds }) =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, speak, importAudio, tick, settle, deliveries } =
          yield* fixture(ready);
        yield* importAudio("earlier", seconds);
        assert.isFalse(yield* detects(service));
        const target = thread("b");
        yield* service.arm({ target });
        assert.deepEqual(yield* armStates(service), [["armed", null]]);
        yield* importAudio("earlier", seconds, "not mine");
        yield* settle;
        assert.deepEqual(yield* armStates(service), [["armed", null]]);

        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "import")));
        yield* tick();
        assert.deepEqual(yield* armStates(service), [["bound", "import"]]);
        // Too little is copied so far to tell it from a live recording.
        yield* importAudio("import", 1);
        yield* tick();
        assert.deepEqual(yield* armStates(service), [["bound", "import"]]);
        yield* importAudio("import", seconds, "not mine either");
        yield* settle;
        assert.deepEqual(yield* armStates(service), [["armed", null]]);

        yield* speak("mine", 20, "mine");
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "mine"]]);
      }),
    ),
  );

  it.effect.each([
    "never starts",
    "is switched off",
    "disappears",
    "is empty",
    "stalls",
    "is ambiguous",
    "takes too long",
  ] as const)("sends the first transcript once when the retry %s", (outcome) =>
    withFs(
      Effect.gen(function* () {
        let jarvis: "off" | "busy" | "ready" = "ready";
        const { service, dir, speak, importAudio, tick, settle, deliveries } = yield* fixture({
          autoRetranscribe: Effect.sync(() => jarvis),
        });
        const target = thread("a");
        yield* service.arm({ target });
        yield* speak("one", 300, "first pass");
        yield* settle;
        switch (outcome) {
          case "never starts":
            yield* tick(59_999);
            assert.deepEqual(deliveries(), []);
            yield* tick(1);
            break;
          case "is switched off":
            jarvis = "off";
            yield* tick(1_999);
            assert.deepEqual(deliveries(), []);
            yield* tick(1);
            break;
          case "disappears":
            yield* importAudio("again", 300);
            yield* tick();
            yield* Effect.promise(() =>
              NodeFSP.rm(NodePath.join(dir, "again"), { recursive: true }),
            );
            yield* tick();
            break;
          case "is empty":
            yield* importAudio("again", 300, {
              rawResult: "",
              duration: 300_000,
              processingTime: 5_000,
            });
            yield* settle;
            break;
          case "stalls":
            yield* importAudio("again", 300);
            yield* tick();
            yield* tick(119_999);
            assert.deepEqual(deliveries(), []);
            yield* tick(1);
            break;
          case "is ambiguous":
            yield* importAudio("again", 300);
            yield* tick();
            yield* importAudio("again-2", 300);
            yield* tick();
            break;
          case "takes too long":
            jarvis = "busy";
            yield* tick(1_199_999);
            assert.deepEqual(deliveries(), []);
            yield* tick(1);
            break;
        }
        assert.deepEqual(deliveries(), [[target, "first pass"]]);

        yield* service.arm({ target: thread("b") });
        yield* importAudio("late", 300, "late retry");
        yield* settle;
        assert.lengthOf(deliveries(), 1);
        assert.deepEqual((yield* armStates(service))[1], ["armed", null]);
      }),
    ),
  );

  it.effect("ignores a late retry after a restart", () =>
    withFs(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-late-" });
        const shared = {
          ...ready,
          homeDir,
          stateFilePath: NodePath.join(homeDir, "consumed.json"),
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { service, speak, tick, settle, deliveries } = yield* fixture(shared);
            yield* service.arm({ target: thread("a") });
            yield* speak("one", 300, "first pass");
            yield* settle;
            yield* tick(60_000);
            assert.lengthOf(deliveries(), 1);
          }),
        );
        const { service, importAudio, settle, deliveries } = yield* fixture(shared);
        yield* importAudio("running", 300);
        yield* service.arm({ target: thread("b") });
        yield* importAudio("running", 300, "late retry");
        yield* importAudio("later", 300, "later retry");
        yield* settle;
        assert.deepEqual(yield* armStates(service), [["armed", null]]);
        assert.deepEqual(deliveries(), []);
      }),
    ),
  );

  it.effect("starts the next arm's timeout once no earlier capture is unfinished", () =>
    withFs(
      Effect.gen(function* () {
        let jarvis: "off" | "busy" = "busy";
        const { service, speak, tick, settle, deliveries } = yield* fixture({
          autoRetranscribe: Effect.sync(() => jarvis),
        });
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 300);
        yield* tick();
        const b = yield* service.arm({ target: thread("b") });
        yield* tick(119_000);
        yield* speak("one", 300, "first pass");
        yield* settle;
        yield* tick(600_000);
        assert.deepEqual(deliveries(), []);
        assert.deepEqual((yield* armStates(service))[1], ["armed", null]);
        jarvis = "off";
        yield* tick(2_000);
        assert.lengthOf(deliveries(), 1);
        yield* tick(119_999);
        assert.isTrue((yield* service.listActiveArms).some(({ armId }) => armId === b.armId));
        yield* tick(1);
        assert.isFalse((yield* service.listActiveArms).some(({ armId }) => armId === b.armId));
      }),
    ),
  );

  it.effect.each([
    { earlier: "is transcribed", ageMs: 5_000 },
    { earlier: "is transcribed", ageMs: 60_000 },
    { earlier: "waits for its retry", ageMs: 5_000 },
    { earlier: "waits for its retry", ageMs: 60_000 },
  ])("arms $ageMs ms into a recording while the earlier one $earlier", ({ earlier, ageMs }) =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, importAudio, tick, settle, jumpWall, deliveries } =
          yield* fixture(ready);
        const a = thread("a");
        const b = thread("b");
        yield* service.arm({ target: a });
        const waits = earlier === "waits for its retry";
        yield* speak("one", 300, waits ? "first pass" : undefined);
        yield* settle;
        yield* speak("two", 15);
        jumpWall(ageMs);
        assert.isTrue(yield* detects(service));
        yield* service.arm({ target: b });
        yield* speak("two", 30);
        yield* tick();
        assert.deepEqual((yield* armStates(service))[1], ["bound", "two"]);
        yield* speak("one", 300, "first pass");
        yield* speak("two", 45, "two");
        yield* settle;
        assert.deepEqual(deliveries(), [[b, "two"]]);
        yield* importAudio("again", 300, "final");
        yield* settle;
        assert.deepEqual(deliveries(), [
          [b, "two"],
          [a, "final"],
        ]);
      }),
    ),
  );

  it.effect("cancels a recording that waits for its retry and leaves the next arm waiting", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, importAudio, tick, settle, deliveries } = yield* fixture(ready);
        const a = yield* service.arm({ target: thread("a") });
        yield* speak("one", 300, "first pass");
        yield* settle;
        const target = thread("b");
        yield* service.arm({ target });
        yield* importAudio("again", 300);
        yield* tick();
        assert.isTrue((yield* service.cancel({ armId: a.armId })).cancelled);
        yield* importAudio("again", 300, "final");
        yield* settle;
        assert.deepEqual(yield* armStates(service), [["armed", null]]);
        yield* speak("two", 20, "two");
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "two"]]);
      }),
    ),
  );

  it.effect.each([
    { seconds: 270, jarvis: "ready", waitMs: 0 },
    { seconds: 270.01, jarvis: "ready", waitMs: 60_000 },
    { seconds: 270, jarvis: "off", waitMs: 0 },
    { seconds: 300, jarvis: "off", waitMs: 2_000 },
  ] as const)(
    "holds a $seconds s recording for $waitMs ms while the retry is $jarvis",
    ({ seconds, jarvis, waitMs }) =>
      withFs(
        Effect.gen(function* () {
          const { service, speak, tick, settle, deliveries } = yield* fixture({
            autoRetranscribe: Effect.succeed(jarvis),
          });
          yield* service.arm({ target: thread("a") });
          yield* speak("one", seconds, "first pass");
          yield* settle;
          if (waitMs > 0) {
            yield* tick(waitMs - 1);
            assert.lengthOf(deliveries(), 0);
            yield* tick(1);
          }
          assert.lengthOf(deliveries(), 1);
        }),
      ),
  );

  it.effect.each([
    { name: "the same length", first: 286.7, elsewhere: 290, retry: 286.7, text: "final" },
    { name: "14 s longer", first: 286.7, elsewhere: 200, retry: 300.7, text: "final" },
    { name: "close to another", first: 286.7, elsewhere: 290, retry: 300.7, text: "first pass" },
  ])("matches a retry that is $name", ({ first, elsewhere, retry, text }) =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, importAudio, settle, tick, deliveries } = yield* fixture(ready);
        yield* speak("elsewhere", elsewhere, "not for Jones Code");
        yield* service.arm({ target: thread("a") });
        yield* speak("one", first, "first pass");
        yield* settle;
        yield* importAudio("again", retry, "final");
        yield* settle;
        yield* tick();
        assert.deepEqual(
          deliveries().map(([, sent]) => sent),
          [text],
        );
      }),
    ),
  );

  it.effect.each([
    { seconds: 300, timed: true },
    { seconds: 310, timed: false },
  ])("times a $seconds s retry of a 300 s recording by when it was spoken", ({ seconds, timed }) =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, speak, importAudio, settle } = yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 300, "first pass");
        yield* settle;
        yield* importAudio("again", seconds, {
          rawResult: "final",
          modeName: "Voice",
          duration: seconds * 1_000,
          segments: [{ text: "final", start: 200, end: 201 }],
        });
        yield* settle;
        const [delivery] = yield* service.listPendingDeliveries;
        const birth = yield* Effect.promise(() => folderTime(NodePath.join(dir, "one")));
        assert.equal(delivery?.text, "final");
        assert.closeTo(delivery?.recordingEndedAtMs ?? 0, birth + 300_300, 1);
        assert.deepEqual(
          delivery?.timeline,
          timed
            ? {
                recordingStartedAtMs: Math.round(birth + 300),
                segments: [{ text: "final", startMs: 200_000, endMs: 201_000 }],
              }
            : null,
        );
      }),
    ),
  );

  it.effect("sends a transcript that finishes as the capture reaches its time limit", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, tick, deliveries } = yield* fixture();
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 1);
        yield* tick();
        for (const seconds of [100, 200, 300, 400, 500]) {
          yield* speak("one", seconds);
          yield* tick(100_000);
        }
        yield* speak("one", 599, "just in time");
        yield* tick(100_000);
        yield* tick(500);
        // Without Jarvis the first transcript is final.
        yield* tick(2_000);
        assert.lengthOf(deliveries(), 1);
      }),
    ),
  );

  it.effect("reports no recording without a recordings folder", () =>
    withFs(
      Effect.gen(function* () {
        const { service } = yield* fixture({ platform: "linux" });
        assert.isFalse(yield* detects(service));
      }),
    ),
  );

  it.effect("closes the watcher on scope finalization even with an armed target", () =>
    withFs(
      Effect.gen(function* () {
        const fixtureAfterClose = yield* Effect.scoped(
          Effect.gen(function* () {
            const setup = yield* fixture();
            yield* setup.service.arm({ target: draft("waiting") });
            assert.deepEqual(setup.watches, [setup.dir]);
            assert.deepEqual(setup.closed, []);
            return setup;
          }),
        );
        assert.deepEqual(fixtureAfterClose.closed, [fixtureAfterClose.dir]);
      }),
    ),
  );

  it.effect("gives a recording being transcribed to the thread armed then, not the next one", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, replaceMeta, jumpWall, tick, settle, deliveries } =
          yield* fixture(ready);
        yield* speak("one", 100);
        jumpWall(105_000);
        assert.isTrue(yield* detects(service));
        yield* service.arm({ target: thread("a") });
        yield* service.arm({ target: thread("b") });
        // The next recording's first file arrives before this transcript does.
        yield* speak("two", 15);
        yield* tick();
        yield* replaceMeta("one", { rawResult: "one", modeName: "Voice" });
        yield* settle;
        yield* speak("two", 30, "two");
        yield* settle;
        assert.sameDeepMembers(deliveries(), [
          [thread("a"), "one"],
          [thread("b"), "two"],
        ]);
      }),
    ),
  );

  it.effect("never gives a longer import to a second recording of the import's length", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, importAudio, tick, settle, deliveries } = yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 286);
        yield* tick();
        yield* service.arm({ target: thread("b") });
        yield* speak("one", 286, "one, first pass");
        yield* speak("two", 300, "two, first pass");
        yield* settle;
        yield* importAudio("one-again", 300, "one, final");
        yield* settle;
        yield* tick(60_000);
        assert.sameDeepMembers(deliveries(), [
          [thread("a"), "one, first pass"],
          [thread("b"), "two, first pass"],
        ]);
      }),
    ),
  );

  it.effect("keeps a live recording bound when the wall clock steps back during it", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, speak, settle, deliveries } = yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        yield* service.arm({ target: thread("b") });
        yield* speak("one", 60, "one");
        yield* Effect.promise(async () => {
          const written = ((await folderTime(NodePath.join(dir, "one"))) + 57_300) / 1_000;
          await NodeFSP.utimes(NodePath.join(dir, "one", "output.wav"), written, written);
        });
        yield* settle;
        yield* speak("two", 30, "two");
        yield* settle;
        assert.deepEqual(deliveries(), [
          [thread("a"), "one"],
          [thread("b"), "two"],
        ]);
      }),
    ),
  );

  it.effect("keeps a short recording it watched when the clock steps back during it", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, record, speak, tick, settle, deliveries } = yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        yield* record("one", 1);
        yield* tick();
        yield* tick(4_000);
        yield* speak("one", 5, "one");
        yield* Effect.promise(async () => {
          const written = ((await folderTime(NodePath.join(dir, "one"))) + 2_000) / 1_000;
          await NodeFSP.utimes(NodePath.join(dir, "one", "output.wav"), written, written);
        });
        yield* settle;
        assert.deepEqual(deliveries(), [[thread("a"), "one"]]);
      }),
    ),
  );

  it.effect("delivers an 11 minute recording that never stopped growing", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, tick, settle, deliveries } = yield* fixture();
        yield* service.arm({ target: thread("a") });
        for (let seconds = 60; seconds <= 660; seconds += 60) {
          yield* speak("one", seconds);
          yield* tick(60_000);
        }
        yield* speak("one", 660, "one");
        yield* settle;
        yield* tick(2_000);
        assert.deepEqual(deliveries(), [[thread("a"), "one"]]);
      }),
    ),
  );

  it.effect("does not count sleep as a stalled recording", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, tick, sleep, settle, deliveries } = yield* fixture();
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 30);
        yield* tick();
        // The first scan after waking runs before Superwhisper writes again.
        yield* sleep(3_600_000);
        yield* speak("one", 60, "one");
        yield* settle;
        assert.deepEqual(deliveries(), [[thread("a"), "one"]]);
      }),
    ),
  );

  it.effect("gives two unfinished recordings to two late threads in the order they were made", () =>
    withFs(
      Effect.gen(function* () {
        const { service, record, speak, settle, deliveries } = yield* fixture();
        yield* speak("one", 40);
        yield* record("two", 15);
        const a = yield* service.arm({ target: thread("a") });
        const b = yield* service.arm({ target: thread("b") });
        assert.deepEqual([a.boundFolderId, b.boundFolderId], ["one", "two"]);
        yield* speak("two", 30, "two");
        yield* settle;
        yield* speak("one", 40, "one");
        yield* settle;
        assert.deepEqual(deliveries(), [
          [b.target, "two"],
          [a.target, "one"],
        ]);
      }),
    ),
  );

  it.effect("takes the older of two recordings whose first files arrive in one scan", () =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, speak, settle, deliveries } = yield* fixture();
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "one")));
        const a = yield* service.arm({ target: thread("a") });
        const b = yield* service.arm({ target: thread("b") });
        yield* speak("one", 10, "one");
        yield* speak("two", 10, "two");
        yield* settle;
        yield* settle;
        assert.deepEqual(deliveries(), [
          [a.target, "one"],
          [b.target, "two"],
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "cancelled while recording", stopped: false },
    { name: "stopped and still being transcribed", stopped: true },
  ])("gives the next recording to the right thread when the first was $name", ({ stopped }) =>
    withFs(
      Effect.gen(function* () {
        const { service, dir, record, speak, tick, settle, deliveries } = yield* fixture();
        const a = thread("a");
        const b = thread("b");
        yield* service.arm({ target: a });
        yield* service.arm({ target: b });
        yield* stopped ? speak("one", 1) : record("one", 1);
        yield* tick(10_000);
        const next = NodePath.join(dir, "next");
        yield* Effect.promise(() => NodeFSP.mkdir(next));
        // The file system dates this folder now, so the first recording must have been written before.
        yield* Effect.promise(async () => {
          const written = ((await folderTime(next)) - 1) / 1_000;
          await NodeFSP.utimes(NodePath.join(dir, "one", "output.wav"), written, written);
        });
        yield* tick(1_000);
        assert.deepEqual(yield* armStates(service), [
          ["bound", "one"],
          stopped ? ["bound", "next"] : ["armed", null],
        ]);
        yield* record("next", 15);
        yield* tick(6_000);
        assert.deepEqual(yield* armStates(service), [
          ["bound", stopped ? "one" : "next"],
          stopped ? ["bound", "next"] : ["armed", null],
        ]);
        yield* speak("next", 30, "next");
        yield* settle;
        assert.deepEqual(deliveries(), [[stopped ? b : a, "next"]]);
        if (stopped) yield* speak("one", 1, "one");
        else yield* speak("two", 20, "two");
        yield* settle;
        assert.deepEqual(deliveries()[1], stopped ? [a, "one"] : [b, "two"]);
      }),
    ),
  );

  it.effect.each(["is transcribed", "waits for its retry"] as const)(
    "survives half an hour of sleep while a recording %s",
    (stage) =>
      withFs(
        Effect.gen(function* () {
          const { service, speak, importAudio, tick, sleep, settle, deliveries } =
            yield* fixture(ready);
          yield* service.arm({ target: thread("a") });
          const waits = stage === "waits for its retry";
          yield* speak("one", 300, waits ? "first pass" : undefined);
          yield* settle;
          yield* sleep(1_800_000);
          yield* tick(30_000);
          assert.deepEqual(deliveries(), []);
          yield* speak("one", 300, "first pass");
          yield* settle;
          yield* importAudio("again", 300, "final");
          yield* settle;
          assert.deepEqual(deliveries(), [[thread("a"), "final"]]);
        }),
      ),
  );

  it.effect("waits as long as Jarvis does after an empty recording", () =>
    withFs(
      Effect.gen(function* () {
        const { service, speak, jumpWall, tick, settle, importAudio, deliveries } =
          yield* fixture(ready);
        yield* service.arm({ target: thread("a") });
        yield* speak("one", 300, "first pass");
        yield* settle;
        yield* speak("tapped", 1, { rawResult: "", duration: 1_000, processingTime: 500 });
        yield* tick(100_000);
        assert.deepEqual(deliveries(), []);
        jumpWall(121_300);
        // Jarvis is free now, and usually needs up to 42 s to start.
        yield* tick(59_999);
        assert.deepEqual(deliveries(), []);
        yield* importAudio("again", 300, "final");
        yield* settle;
        assert.deepEqual(deliveries(), [[thread("a"), "final"]]);
      }),
    ),
  );
});
