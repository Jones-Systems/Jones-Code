/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// oxlint-disable effecttsgo/node-builtin-import -- The synthetic recordings use real inode and birth-time metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SuperwhisperEvent,
  SuperwhisperRecordingCheck,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { makeDesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";
import * as MetaParser from "./metaParser.ts";
import * as RootResolver from "./rootResolver.ts";
import { EARLY_META, wav } from "./superwhisperFixtures.ts";

const thread = (threadId: string): SuperwhisperTarget => ({
  kind: "thread",
  environmentId: EnvironmentId.make("test-environment"),
  threadId,
});
const draft = (draftId: string): SuperwhisperTarget => ({ kind: "draft", draftId });
const SETTLED_FS_NOW_MS = 4_000_000_000_000;
const settledFsNow = () => SETTLED_FS_NOW_MS;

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

  /** A recording whose transcript was finished `agoMs` before the simulated wall clock's time. */
  const writeFinished = (id: string, metadata: Record<string, unknown>, agoMs: number) =>
    Effect.gen(function* () {
      yield* writeFolder(id, metadata);
      const finished = (wallBase + wallOffset - agoMs) / 1_000;
      yield* Effect.promise(() =>
        NodeFSP.utimes(NodePath.join(dir, id, "meta.json"), finished, finished),
      );
    });

  /** Lets time pass while the app keeps scanning. */
  const tick = Effect.fnUntraced(function* (ms = 0) {
    for (let left = ms; left > 5_000; left -= 5_000) {
      time += 5_000;
      yield* service.scanNow;
    }
    time += ms > 5_000 ? ms % 5_000 || 5_000 : ms;
    yield* service.scanNow;
  });
  const deliveries = () =>
    events.flatMap((event) =>
      event.type === "delivery-ready"
        ? [[event.delivery.target, event.delivery.text] as const]
        : [],
    );
  const ended = () => {
    const event = events.at(-1);
    return event?.type === "arm-ended" ? [event.arm.state, event.arm.reason] : null;
  };
  const writeAudio = (id: string, seconds: number, writtenAfterMs: number) =>
    Effect.promise(async () => {
      const folder = NodePath.join(dir, id);
      await NodeFSP.mkdir(folder, { recursive: true });
      const birth = await folderTime(folder);
      wallBase = birth;
      // Date the file before a scan can see it.
      const temporary = NodePath.join(dir, `.${id}.wav`);
      await NodeFSP.writeFile(temporary, wav(seconds));
      const written = (birth + writtenAfterMs) / 1_000;
      await NodeFSP.utimes(temporary, written, written);
      await NodeFSP.rename(temporary, NodePath.join(folder, "output.wav"));
    });
  const finishWith =
    (write: (id: string, seconds: number) => Effect.Effect<void>) =>
    (id: string, seconds: number, transcript?: string | Record<string, unknown>) =>
      Effect.gen(function* () {
        yield* write(id, seconds);
        yield* replaceMeta(
          id,
          transcript === undefined
            ? EARLY_META
            : typeof transcript === "string"
              ? { rawResult: transcript, modeName: "Voice", duration: seconds * 1_000 }
              : transcript,
        );
      });

  return {
    service,
    changes,
    /** A dictation, running until it has a transcript: writing its audio takes as long as saying it. */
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
    writeFinished,
    replaceMeta,
    jumpWall: (ms: number) => {
      wallOffset += ms;
    },
    grow: (id: string) =>
      Effect.promise(() => NodeFSP.appendFile(NodePath.join(dir, id, "output.wav"), "more")),
    tick,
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
    /** Accepts every delivery, and returns how the last capture ended. */
    acknowledge: Effect.gen(function* () {
      for (const { armId, deliveryId } of yield* service.listPendingDeliveries) {
        yield* service.acknowledgeDelivery({ armId, deliveryId });
      }
      return ended();
    }),
    ended,
    startFolder: (id: string) => Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, id))),
    /** Lets `ms` pass, and checks that nothing is sent a moment earlier. */
    holdsFor: Effect.fnUntraced(function* (ms: number) {
      yield* tick(ms - 1);
      assert.deepEqual(deliveries(), []);
      yield* tick(1);
    }),
    deliveries,
  };
});

const run = <A, E, R>(play: () => Generator<Effect.Effect<unknown, E, R>, A>) =>
  Effect.gen(play).pipe(Effect.provide(NodeServices.layer), Effect.scoped);
const check = <A, E>(
  name: string,
  play: () => Generator<Effect.Effect<unknown, E, NodeServices.NodeServices | Scope.Scope>, A>,
) => it.effect(name, () => run(play));
const checkSerial = <A, E>(
  name: string,
  play: () => Generator<Effect.Effect<unknown, E, NodeServices.NodeServices | Scope.Scope>, A>,
) => it.effect(name, () => run(play), { concurrent: false });

const ready = { autoRetranscribe: Effect.succeed("ready" as const) };
type Service = Effect.Success<ReturnType<typeof fixture>>["service"];
const detects = (service: Service) =>
  Effect.map(service.detectRecording, ({ available }) => available);
const found = (state: { readonly stopped?: true; readonly taken?: true }) => {
  return { available: true, stopped: false, taken: false, ...state };
};
function assertDetected(check: SuperwhisperRecordingCheck, state: { readonly stopped?: true }) {
  const { recordingIdentity, ...status } = check;
  assert.isString(recordingIdentity);
  assert.deepEqual(status, found(state));
}

/** Collects every log line with its annotations. */
function logCollector() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = Logger.make(({ message, fiber }) => {
    lines.push({
      message: Array.isArray(message) ? message.join(" ") : message,
      ...fiber.getRef(References.CurrentLogAnnotations),
    });
  });
  return {
    lines,
    endings: () =>
      lines.flatMap(({ message, ending }) =>
        message === "recording capture ended" ? [ending] : [],
      ),
    layer: Logger.layer([logger]),
  };
}

const armStates = (service: Service) =>
  Effect.map(service.listActiveArms, (arms) =>
    arms.map(({ state, boundFolderId }) => [state, boundFolderId]),
  );

describe("DesktopSuperwhisperService", { concurrent: true }, () => {
  it.effect.each(["cancel", "timeout"] as const)(
    "releases a stalled setup on %s without watching or sending and allows a retry",
    (action) =>
      run(function* () {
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
        if (started.type !== "arm-updated") return yield* Effect.die("Expected a cancellable arm");
        const { armId } = started.arm;
        if (action === "cancel") {
          assert.isTrue((yield* service.cancel({ armId })).cancelled);
        } else {
          yield* TestClock.adjust(120_000);
        }
        const ended = yield* Fiber.join(request);
        assert.include(
          ended,
          action === "cancel"
            ? { armId, state: "cancelled", failureCode: "cancelled_by_person" }
            : { armId, state: "held", failureCode: "setup_timed_out" },
        );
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
  );

  check("keeps an earlier delivery and the next capture visible during slow setup", function* () {
    const stalled = yield* Deferred.make<void>();
    let stallNextRead = false;
    const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
      get: Effect.gen(function* () {
        if (stallNextRead) {
          stallNextRead = false;
          yield* Deferred.succeed(stalled, undefined);
          return yield* Effect.never;
        }
        return DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
      }),
    });
    const { service, writeFolder, settle, events, deliveries, acknowledge } = yield* fixture(
      {},
      settings,
    );
    const first = thread("first");
    yield* service.arm({ target: first });
    yield* writeFolder("first", { rawResult: "ready", modeName: "Voice" });
    yield* settle;
    const pending = yield* service.listPendingDeliveries;
    assert.lengthOf(pending, 1);
    const [delivery] = pending;
    if (!delivery) return yield* Effect.die("Expected the first capture's delivery");

    stallNextRead = true;
    const second = yield* service.arm({ target: draft("second") }).pipe(Effect.forkChild);
    yield* Deferred.await(stalled);
    const started = events.at(-1);
    if (started?.type !== "arm-updated") return yield* Effect.die("Expected a second capture");

    const { activeArms } = yield* service.getStatus;
    assert.lengthOf(activeArms, 2);
    assert.include(activeArms[0], { state: "delivering", deliveryId: delivery.deliveryId });
    assert.deepEqual(activeArms[1], started.arm);
    assert.deepEqual(yield* service.listPendingDeliveries, pending);
    assert.isTrue((yield* service.cancel({ armId: started.arm.armId })).cancelled);
    assert.equal((yield* Fiber.join(second)).state, "cancelled");
    yield* acknowledge;
    assert.deepEqual(yield* service.listActiveArms, []);
    assert.deepEqual(yield* service.listPendingDeliveries, []);
    assert.deepEqual(deliveries(), [[first, "ready"]]);
  });

  it.effect.each([
    { name: "with usable word timing", end: 0.2, timed: true },
    { name: "without unusable word timing", end: Number.NaN, timed: false },
  ])("delivers a question's recording $name", ({ end, timed }) =>
    run(function* () {
      const { service, writeFolder, tick, settle } = yield* fixture();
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
      yield* settle;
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
  );

  check(
    "excludes a recording finished five seconds earlier and delivers the next new folder once",
    function* () {
      const { service, dir, writeFolder, tick, events, watches, closed, jumpWall } =
        yield* fixture();
      yield* writeFolder("existing", { rawResult: "old transcription", modeName: "Voice" });
      // The synthetic wall clock sees the just-created folder as five seconds old.
      jumpWall(4_000);
      const arm = yield* service.arm({ target: draft("first") });
      assert.equal(arm.state, "armed");
      assert.deepEqual(watches, [dir]);
      assert.deepEqual(yield* service.listPendingDeliveries, []);

      // New folders have the real time, which the simulated clock must not be ahead of.
      jumpWall(-4_000);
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
    },
  );

  check(
    "binds one recent incomplete folder immediately and reuses the same target arm",
    function* () {
      const { service, writeFolder, watches } = yield* fixture();
      yield* writeFolder("recording");
      const input = { target: thread("same"), modeProfile: "raw" } as const;
      const [arm, duplicate] = yield* Effect.all([service.arm(input), service.arm(input)], {
        concurrency: "unbounded",
      });
      assert.include(arm, { state: "bound", boundFolderId: "recording" });
      assert.deepEqual(duplicate, arm);
      assert.lengthOf(watches, 1);
    },
  );

  checkSerial(
    "skips archived folders without opening files or polling their old contents",
    function* () {
      const { service, dir, writeFolder, jumpWall, tick, grow } = yield* fixture();
      const ids = ["1000000000", "1000000000000", "archive", ".hidden"];
      for (const id of ids) yield* writeFolder(id, { rawResult: "" });
      jumpWall(10_900_000);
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
      assert.deepEqual(folderStats, [NodePath.join(dir, "archive")]);
      assert.equal(reads.mock.calls.length, 0);
    },
  );

  check(
    "allows five minutes of timestamp skew and uses the configured directory age",
    function* () {
      const { service, dir, writeFolder, jumpWall } = yield* fixture({ lookbackMs: 10_000 });
      const birth = yield* Effect.promise(() => folderTime(dir));
      const id = String(Math.floor((birth - 120_000) / 1_000));
      yield* writeFolder(id);
      const active = yield* service.arm({ target: draft("recent") });
      assert.include(active, { state: "bound", boundFolderId: id });
      yield* service.cancel({ armId: active.armId });
      jumpWall(30_000);
      const waiting = yield* service.arm({ target: draft("older") });
      assert.equal(waiting.state, "armed");
    },
  );

  check("claims a recording completed during setup without a watcher hint or timer", function* () {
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
  });

  check("claims an existing recording whose metadata completes during setup", function* () {
    const resume = yield* Deferred.make<void>();
    const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
      get: Deferred.await(resume).pipe(Effect.as(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS)),
    });
    const setup = yield* fixture({}, settings);
    const { service, dir, changes, writeFolder, replaceMeta, settle, deliveries } = setup;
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
    const { target } = yield* Fiber.join(request);
    yield* settle;
    assert.deepEqual(deliveries(), [[target, "finished during setup"]]);
  });

  check("delivers the detected recording when it finishes before arming", function* () {
    const { service, writeFolder, replaceMeta, jumpWall, settle, deliveries } = yield* fixture();
    const target = thread("enter");
    yield* writeFolder("detected", { rawResult: "" });
    const { available, recordingIdentity } = yield* service.detectRecording;
    assert.isTrue(available);
    yield* replaceMeta("detected", { rawResult: "the detected words", modeName: "Voice" });
    jumpWall(10_000);
    yield* service.arm({ target, recordingIdentity });
    yield* writeFolder("next", { rawResult: "unrelated words", modeName: "Voice" });
    yield* settle;

    assert.deepEqual(deliveries(), [[target, "the detected words"]]);
  });

  it.effect.each([
    { change: "was delivered", reason: "already taken" },
    { change: "was claimed", reason: "already taken" },
    { change: "was deleted", reason: "could not be verified" },
    { change: "was replaced", reason: "could not be verified" },
    { change: "was moved into a replacement root", reason: "could not be verified" },
  ] as const)("holds an exact arm when its detected recording $change", ({ change, reason }) =>
    run(function* () {
      const { service, dir, writeFolder, replaceMeta, settle, acknowledge, deliveries, ended } =
        yield* fixture();
      const target = thread("enter");
      const owner = thread("earlier-capture");
      yield* writeFolder("detected", { rawResult: "" });
      const { recordingIdentity } = yield* service.detectRecording;
      assert.isString(recordingIdentity);

      if (change === "was delivered" || change === "was claimed") {
        yield* service.arm({ target: owner });
        if (change === "was delivered") {
          yield* replaceMeta("detected", { rawResult: "first words", modeName: "Voice" });
          yield* settle;
          assert.deepEqual(yield* acknowledge, ["delivered", null]);
        }
      } else {
        const path = NodePath.join(dir, "detected");
        yield* Effect.promise(async () => {
          if (change === "was deleted") await NodeFSP.rm(path, { recursive: true });
          else if (change === "was replaced") await NodeFSP.rename(path, `${path}-original`);
          else {
            await NodeFSP.rename(dir, `${dir}-original`);
            await NodeFSP.mkdir(dir);
            await NodeFSP.rename(NodePath.join(`${dir}-original`, "detected"), path);
          }
        });
        if (change === "was replaced") {
          yield* writeFolder("detected", { rawResult: "replacement words", modeName: "Voice" });
        }
      }

      const arm = yield* service.arm({ target, recordingIdentity });
      const failureCode = reason === "already taken" ? "recording_taken" : "recording_unverified";
      assert.include(arm, { state: "held", boundFolderId: null, failureCode });
      assert.include(arm.reason ?? "", reason);
      assert.deepEqual(ended(), ["held", arm.reason]);

      yield* writeFolder("next", { rawResult: "unrelated words", modeName: "Voice" });
      yield* settle;
      assert.deepEqual(deliveries(), change === "was delivered" ? [[owner, "first words"]] : []);
      assert.isFalse((yield* service.listActiveArms).some(({ armId }) => armId === arm.armId));
    }),
  );

  check("binds the detected recording while it is still running", function* () {
    const { service, writeFolder, replaceMeta, settle, deliveries } = yield* fixture();
    const target = thread("enter");
    yield* writeFolder("detected", { rawResult: "" });
    const { recordingIdentity } = yield* service.detectRecording;
    assert.isString(recordingIdentity);
    const arm = yield* service.arm({ target, recordingIdentity });
    assert.include(arm, { state: "bound", boundFolderId: "detected" });

    yield* replaceMeta("detected", { rawResult: "first words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(deliveries(), [[target, "first words"]]);
  });

  it.effect.each([
    { capture: "exact", shiftMs: -0.000244140625 },
    { capture: "exact", shiftMs: 0.000244140625 },
    { capture: "next", shiftMs: -0.000244140625 },
    { capture: "next", shiftMs: 0.000244140625 },
  ] as const)(
    "keeps an $capture capture when macOS rewrites folder birth times by $shiftMs ms",
    ({ capture, shiftMs }) =>
      run(function* () {
        const { service, dir, startFolder, writeFolder, replaceMeta, settle, deliveries } =
          yield* fixture();
        const readStats = MetaParser.readPathStats;
        let rewrittenMs = 0;
        using _stats = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
          const result = await readStats(path);
          if (result.kind === "ready" && (path === dir || path === NodePath.join(dir, "live"))) {
            result.stats.birthtimeMs = Math.floor(result.stats.birthtimeMs) + 0.25 + rewrittenMs;
          }
          return result;
        });
        const target = thread("speaking");
        const later = thread("waiting");
        yield* startFolder("live");
        const { recordingIdentity } = yield* service.detectRecording;
        assert.isString(recordingIdentity);
        const arm = yield* service.arm(
          capture === "exact" ? { target, recordingIdentity } : { target },
        );
        assert.include(arm, { state: "bound", boundFolderId: "live" });
        yield* service.arm({ target: later });

        // First while the folder is empty, and again once it has files.
        rewrittenMs = shiftMs;
        yield* settle;
        assert.deepEqual((yield* armStates(service))[0], ["bound", "live"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "live", "output.wav"), "wave"),
        );
        yield* settle;
        rewrittenMs = 0;
        yield* replaceMeta("live", { rawResult: "my words", modeName: "Voice" });
        yield* settle;
        yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
        yield* settle;
        assert.deepEqual(deliveries(), [
          [target, "my words"],
          [later, "next words"],
        ]);
      }),
    { concurrent: false },
  );

  check("does not switch an exact arm from an empty folder to a later recording", function* () {
    const { service, dir, startFolder, writeFolder, settle, deliveries, ended } = yield* fixture();
    const target = thread("enter");
    yield* startFolder("empty");
    const { recordingIdentity } = yield* service.detectRecording;
    assert.isString(recordingIdentity);
    const arm = yield* service.arm({ target, recordingIdentity });
    assert.include(arm, { state: "bound", boundFolderId: "empty" });

    yield* writeFolder("next", { rawResult: "unrelated words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(yield* armStates(service), [["bound", "empty"]]);
    yield* Effect.promise(() => NodeFSP.rmdir(NodePath.join(dir, "empty")));
    yield* settle;
    assert.deepEqual(deliveries(), []);
    assert.deepEqual(yield* service.listActiveArms, []);
    assert.match(ended()?.[1] ?? "", /could not be verified|cancelled/);
  });

  check("queues for the next recording when the check says another capture has it", function* () {
    const { service, writeFolder, replaceMeta, settle, deliveries } = yield* fixture();
    const owner = thread("earlier-capture");
    const target = thread("enter");
    yield* writeFolder("taken", { rawResult: "" });
    yield* service.arm({ target: owner });
    const detection = yield* service.detectRecording;
    assert.deepEqual(detection, found({ taken: true }));
    const arm = yield* service.arm({ target, recordingIdentity: detection.recordingIdentity });
    assert.include(arm, { state: "armed", boundFolderId: null });

    yield* replaceMeta("taken", { rawResult: "first words", modeName: "Voice" });
    yield* settle;
    yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(deliveries(), [
      [owner, "first words"],
      [target, "next words"],
    ]);
  });

  check(
    "an arm without a recording identity keeps the existing next-recording behavior",
    function* () {
      const { service, writeFolder, replaceMeta, jumpWall, settle, deliveries } = yield* fixture();
      const target = thread("enter");
      yield* writeFolder("detected", { rawResult: "" });
      assert.isTrue(yield* detects(service));
      yield* replaceMeta("detected", { rawResult: "first words", modeName: "Voice" });
      jumpWall(10_000);
      const arm = yield* service.arm({ target });
      assert.include(arm, { state: "armed", boundFolderId: null });

      // New folders have the real time, which the simulated clock must not be ahead of.
      jumpWall(-10_000);
      yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
      yield* settle;
      assert.deepEqual(deliveries(), [[target, "next words"]]);
    },
  );

  check("sends a recording that finished just before the press, once", function* () {
    const { service, writeFinished, settle, deliveries, acknowledge } = yield* fixture();
    const target = thread("pressed");
    yield* writeFinished("spoken", { rawResult: "my words", modeName: "Voice" }, 750);
    const arm = yield* service.arm({ target });
    assert.include(arm, { state: "bound", boundFolderId: "spoken" });
    yield* settle;
    assert.deepEqual(deliveries(), [[target, "my words"]]);
    assert.deepEqual(yield* acknowledge, ["delivered", null]);
  });

  it.effect.each([2_500, 60_000])(
    "leaves a recording that finished %s ms before the press alone and waits for the next",
    (agoMs) =>
      run(function* () {
        const { service, writeFinished, writeFolder, settle, deliveries } = yield* fixture();
        const target = thread("pressed");
        yield* writeFinished("elsewhere", { rawResult: "a note", modeName: "Voice" }, agoMs);
        assert.include(yield* service.arm({ target }), { state: "armed", boundFolderId: null });
        yield* settle;
        assert.deepEqual(deliveries(), []);
        yield* writeFolder("next", { rawResult: "my words", modeName: "Voice" });
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "my words"]]);
      }),
  );

  it.effect.each([
    { was: "sent", rawResult: "first words" },
    { was: "cancelled", rawResult: "first words" },
    { was: "cancelled without any words", rawResult: "" },
  ])("does not take a just-finished recording again after it was $was", ({ was, rawResult }) =>
    run(function* () {
      const { service, writeFinished, writeFolder, tick, settle, deliveries, acknowledge } =
        yield* fixture();
      const first = yield* service.arm({ target: thread("first") });
      const metadata = { rawResult, modeName: "Voice", duration: 5_000, processingTime: 400 };
      yield* writeFinished("one", metadata, 750);
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["stabilizing", "one"]]);
      if (was === "sent") {
        yield* settle;
        assert.deepEqual(yield* acknowledge, ["delivered", null]);
      } else {
        assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);
      }
      const sent = was === "sent" ? [[first.target, rawResult] as const] : [];
      assert.deepEqual(deliveries(), sent);

      const target = thread("second");
      assert.include(yield* service.arm({ target }), { state: "armed", boundFolderId: null });
      yield* settle;
      assert.deepEqual(deliveries(), sent);
      yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
      yield* settle;
      assert.deepEqual(deliveries(), [...sent, [target, "next words"]]);
    }),
  );

  check(
    "does not take a recording without words again when it finishes during setup",
    function* () {
      const { service, writeFinished, writeFolder, tick, settle, deliveries } = yield* fixture();
      const first = yield* service.arm({ target: thread("first") });
      const metadata = { rawResult: "", modeName: "Voice", duration: 5_000, processingTime: 400 };
      // Its transcript is finished just after the next press.
      yield* writeFinished("one", metadata, -500);
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["stabilizing", "one"]]);
      assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);

      const target = thread("second");
      assert.include(yield* service.arm({ target }), { state: "armed", boundFolderId: null });
      yield* settle;
      assert.deepEqual(deliveries(), []);
      yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
      yield* settle;
      assert.deepEqual(deliveries(), [[target, "next words"]]);
    },
  );

  check("leaves a just-finished recording to the capture that has it", function* () {
    const { service, writeFolder, replaceMeta, settle, deliveries } = yield* fixture();
    const owner = thread("owner");
    const target = thread("pressed");
    yield* writeFolder("one");
    assert.equal((yield* service.arm({ target: owner })).boundFolderId, "one");
    yield* replaceMeta("one", { rawResult: "first words", modeName: "Voice" });
    assert.include(yield* service.arm({ target }), { state: "armed", boundFolderId: null });
    yield* settle;
    assert.deepEqual(deliveries(), [[owner, "first words"]]);
    yield* writeFolder("next", { rawResult: "next words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(deliveries(), [
      [owner, "first words"],
      [target, "next words"],
    ]);
  });

  it.effect.each([
    { when: "before it is sent", afterMs: 250, sentBefore: 0 },
    { when: "after it is sent", afterMs: 600, sentBefore: 1 },
  ])(
    "sends a just-finished recording once when its metadata is rewritten $when",
    ({ afterMs, sentBefore }) =>
      run(function* () {
        const { service, writeFinished, replaceMeta, tick, settle, deliveries, acknowledge } =
          yield* fixture();
        const target = thread("pressed");
        const metadata = { rawResult: "my words", modeName: "Voice" };
        yield* writeFinished("spoken", metadata, 750);
        yield* service.arm({ target });
        yield* tick();
        yield* tick(afterMs);
        assert.lengthOf(deliveries(), sentBefore);
        yield* replaceMeta("spoken", { ...metadata, processingTime: 400 });
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "my words"]]);
        assert.deepEqual(yield* acknowledge, ["delivered", null]);

        const later = yield* service.arm({ target: thread("later") });
        assert.include(later, { state: "armed", boundFolderId: null });
        yield* settle;
        assert.lengthOf(deliveries(), 1);
      }),
  );

  it.effect.each([
    { edge: "just inside", beforeMs: 1_999.7, state: "delivering" },
    { edge: "just outside", beforeMs: 2_000.3, state: "armed" },
  ])(
    "counts fractions of a millisecond for a recording finished $edge the two seconds before",
    ({ beforeMs, state }) =>
      run(function* () {
        const armedAt = "2026-12-13T18:39:44.123Z";
        const fractional = Date.parse(armedAt) - beforeMs;
        const { service, dir, writeFolder, settle } = yield* fixture({ nowWallIso: () => armedAt });
        yield* writeFolder("existing", { rawResult: "words", modeName: "Voice" });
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
          .mockImplementation(async (path) => {
            const files = await readFiles(path);
            const wavStats = files.wavStats && { ...files.wavStats, mtimeMs: fractional };
            return { ...files, wavStats, metaMtimeMs: fractional };
          });
        yield* service.arm({ target: draft("fraction") });
        yield* settle;
        assert.equal((yield* service.listActiveArms)[0]?.state, state);
      }),
    { concurrent: false },
  );

  it.effect.each([
    { action: "appears", ageMs: 30_000, atOnce: true },
    { action: "changes", ageMs: 30_000, atOnce: true },
    { action: "appears", ageMs: 700_000, atOnce: false },
    { action: "changes", ageMs: 700_000, atOnce: false },
  ])(
    "binds a WAV written $ageMs ms ago at once ($atOnce) or when only its metadata $action",
    ({ action, ageMs, atOnce }) =>
      run(function* () {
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
        const [delivery] = yield* service.listPendingDeliveries;
        assert.include(delivery, { text: "cloud result", durationMs: 81_400 });
      }),
  );

  check(
    "binds an empty new folder before the first flush and waits for stable metadata",
    function* () {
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
    },
  );

  check(
    "re-arms after an empty folder disappears without replaying a past recording",
    function* () {
      const { service, dir, writeFolder, writeFinished, tick, events, settle, deliveries } =
        yield* fixture();
      yield* writeFinished("past", { rawResult: "old speech" }, 5_000);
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
      yield* settle;
      assert.deepEqual(deliveries(), [[arm.target, "new speech"]]);
      assert.isFalse(events.some((event) => event.type === "arm-ended"));
    },
  );

  it.effect.each(["new", "progressed"] as const)(
    "switches directly from an empty folder to a %s recording",
    (source) =>
      run(function* () {
        const setup = yield* fixture();
        const { service, startFolder, writeFolder, replaceMeta, tick, jumpWall } = setup;
        if (source === "progressed") {
          yield* writeFolder("real");
          jumpWall(700_000);
        }
        const { target } = yield* service.arm({ target: draft(source), modeProfile: "raw" });
        // New folders have the real time, which the simulated clock must not be ahead of.
        if (source === "progressed") jumpWall(-700_000);
        yield* startFolder("ghost");
        yield* tick();
        yield* startFolder("another-empty");
        yield* tick();
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "ghost");

        const metadata = { rawResult: "actual speech" };
        if (source === "new") yield* writeFolder("real", metadata);
        else {
          yield* replaceMeta("real", metadata);
          yield* tick(23);
          // The older recording counts only once the newer folder has been empty for too long.
          assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "ghost");
          jumpWall(20_000);
        }
        yield* tick(23);
        const bound = setup.events.map((event) =>
          event.type === "arm-updated" ? event.arm.boundFolderId : event.type,
        );
        assert.deepEqual(bound, [null, "ghost", "real"]);
        yield* tick();
        yield* tick(500);
        assert.deepEqual(setup.deliveries(), [[target, "actual speech"]]);
      }),
  );

  checkSerial("keeps the original folder if its first WAV arrives during the search", function* () {
    const { service, dir, writeFolder, tick } = yield* fixture();
    yield* service.arm({ target: draft("first-write") });
    const original = NodePath.join(dir, "original");
    yield* Effect.promise(() => NodeFSP.mkdir(original));
    yield* tick();
    assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "original");

    yield* writeFolder("other");
    const readFiles = MetaParser.readRecordingFiles;
    let flushed = false;
    using _files = vi.spyOn(MetaParser, "readRecordingFiles").mockImplementation(async (path) => {
      if (path === NodePath.join(dir, "other")) {
        await NodeFSP.writeFile(NodePath.join(original, "output.wav"), "wave");
        flushed = true;
      }
      return readFiles(path);
    });
    yield* tick();
    assert.isTrue(flushed);
    assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "original");
  });

  check(
    "preserves FIFO while an empty claim is pending and leaves that folder to nobody",
    function* () {
      const { service, startFolder, writeFolder, replaceMeta, tick, settle, deliveries } =
        yield* fixture();
      const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
      yield* startFolder("empty");
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "empty"]]);
      yield* writeFolder("live");
      const second = yield* service.arm({ target: thread("second"), modeProfile: "raw" });
      assert.equal(second.state, "armed");
      yield* tick();
      assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "live");
      yield* replaceMeta("live", { rawResult: "first speech" });
      yield* replaceMeta("empty", { rawResult: "second speech" });
      yield* settle;
      assert.deepEqual(deliveries(), [[first.target, "first speech"]]);
    },
  );

  check(
    "preserves FIFO when a second empty folder appears while an earlier claim is empty",
    function* () {
      const { service, dir, startFolder, replaceMeta, tick, settle, deliveries } = yield* fixture();
      const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
      yield* startFolder("empty-a");
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "empty-a"]]);
      yield* service.arm({ target: thread("second"), modeProfile: "raw" });
      yield* startFolder("empty-b");
      yield* tick();
      const waiting = ["armed", null];
      assert.deepEqual(yield* armStates(service), [["bound", "empty-a"], waiting]);

      yield* Effect.promise(async () => {
        await NodeFSP.rm(NodePath.join(dir, "empty-a"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(dir, "empty-b", "output.wav"), "wave");
      });
      yield* replaceMeta("empty-b", { rawResult: "for first" });
      yield* settle;
      assert.deepEqual(deliveries(), [[first.target, "for first"]]);
      assert.deepEqual((yield* armStates(service))[1], waiting);
    },
  );

  it.effect.each(["before write", "after write"] as const)(
    "excludes a cancelled provisional folder from waiting arms (%s)",
    (timing) =>
      run(function* () {
        const { service, dir, startFolder, replaceMeta, tick, settle } = yield* fixture();
        const first = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
        yield* startFolder("cancelled");
        yield* tick();
        assert.deepEqual(yield* armStates(service), [["bound", "cancelled"]]);
        const second = yield* service.arm({ target: thread("second"), modeProfile: "raw" });
        const wav = NodePath.join(dir, "cancelled", "output.wav");
        const populate = Effect.promise(() => NodeFSP.writeFile(wav, "wave")).pipe(
          Effect.andThen(replaceMeta("cancelled", { rawResult: "cancelled speech" })),
        );
        if (timing === "after write") yield* populate;
        assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);
        if (timing === "before write") yield* populate;
        yield* settle;
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        assert.deepEqual(yield* service.listActiveArms, [second]);
      }),
  );

  it.effect.each([
    { scenario: "stays", bound: null },
    { scenario: "disappears before the deadline", bound: "late" },
    { scenario: "disappears after the deadline", bound: null },
  ])(
    "enforces the start deadline on an empty folder that $scenario",
    ({ scenario, bound }) =>
      run(function* () {
        let now = 0;
        const options = { nowMonotonicMs: () => now, armStartTimeoutMs: 5_000 };
        const { service, dir, writeFolder, ended } = yield* fixture(options);
        yield* service.arm({ target: draft("deadline"), modeProfile: "raw" });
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
            if (scenario !== "stays" && path === NodePath.join(dir, "late") && !removed) {
              removed = true;
              if (scenario === "disappears after the deadline") now = 5_000;
              await NodeFSP.rm(emptyDir, { recursive: true });
            }
            return readFiles(path);
          });
        now = scenario === "stays" ? 5_000 : 4_999;
        yield* service.scanNow;
        assert.equal(removed, scenario !== "stays");
        assert.equal((yield* service.listActiveArms)[0]?.boundFolderId ?? null, bound);
        if (bound) return;
        const reason = "No Superwhisper recording started before the arm timed out.";
        assert.deepEqual(ended(), ["expired", reason]);
        assert.deepEqual(yield* service.listActiveArms, []);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
    { concurrent: false },
  );

  checkSerial(
    "does not commit a provisional empty folder on a transient metadata stat failure",
    function* () {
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
    },
  );

  it.effect.each(["invalid meta symlink", "unrelated file"] as const)(
    "holds a provisional empty folder when an %s appears",
    (kind) =>
      run(function* () {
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
  );

  checkSerial(
    "retries instead of holding when output.wav arrives during the provisional empty check",
    function* () {
      const { service, dir, replaceMeta, tick, events } = yield* fixture();
      const arm = yield* service.arm({ target: draft("toctou"), modeProfile: "raw" });
      const raceDir = NodePath.join(dir, "race");
      yield* Effect.promise(() => NodeFSP.mkdir(raceDir));
      yield* tick();
      assert.equal((yield* service.listActiveArms)[0]?.boundFolderId, "race");

      const readFiles = MetaParser.readRecordingFiles;
      let raced = false;
      using _files = vi.spyOn(MetaParser, "readRecordingFiles").mockImplementation(async (path) => {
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
    },
  );

  check(
    "delivers a finished empty recording instead of stalling and excludes prior empty ones",
    function* () {
      const { service, writeFolder, tick, jumpWall, settle } = yield* fixture();
      const mode = { modeName: "Custom", languageModelName: "Sonnet 5.5" };
      const times = { duration: 17_538, processingTime: 20_466 };
      const empty = { ...mode, ...times, rawResult: "", result: "" };
      yield* writeFolder("prior-empty", empty);
      jumpWall(5_000);
      const arm = yield* service.arm({ target: draft("empty-done"), modeProfile: "auto" });
      assert.equal(arm.state, "armed");
      yield* tick();
      assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
      // New folders have the real time, which the simulated clock must not be ahead of.
      jumpWall(-5_000);
      yield* writeFolder("current-empty", empty);
      yield* settle;
      const expected = { armId: arm.armId, folderId: "current-empty", durationMs: 17_538 };
      const [delivery] = yield* service.listPendingDeliveries;
      assert.include(delivery, { ...expected, text: "", rawText: "" });
    },
  );

  check("delivers delayed Superwhisper 2.18.5 Voice to text files in auto mode", function* () {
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
  });

  checkSerial(
    "does not deliver a completed recording after a transient baseline read",
    function* () {
      const { service, dir, writeFinished, tick, settle } = yield* fixture();
      yield* writeFinished("existing", { rawResult: "old transcript", modeName: "Voice" }, 5_000);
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
      yield* settle;
      assert.isAbove(attempts, 2);
      assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
      assert.deepEqual(yield* service.listPendingDeliveries, []);
    },
  );

  checkSerial("retries a transient directory observation during setup", function* () {
    const { service, dir, writeFolder } = yield* fixture();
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
    assert.include(arm, { state: "bound", boundFolderId: "retry" });
  });

  check(
    "takes the newest recording that had gone quiet once it grows, never an older one",
    function* () {
      const { service, startFolder, writeFolder, grow, jumpWall, tick } = yield* fixture();
      yield* writeFolder("one");
      yield* writeFolder("two");
      jumpWall(700_000);
      assert.equal((yield* service.arm({ target: draft("waiting") })).state, "armed");
      yield* grow("one");
      yield* tick(250);
      assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
      yield* startFolder("empty");
      yield* grow("two");
      yield* tick(250);
      assert.deepEqual(yield* armStates(service), [["bound", "two"]]);
    },
  );

  check(
    "waits for LLM output and restarts stability on both metadata and WAV changes",
    function* () {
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
    },
  );

  check(
    "claims new recordings FIFO and never passes the released claim to another waiting arm",
    function* () {
      const { service, writeFolder, tick, watches, acknowledge } = yield* fixture();
      const a = yield* service.arm({ target: thread("a"), modeProfile: "raw" });
      const b = yield* service.arm({ target: thread("b"), modeProfile: "raw" });
      yield* tick();
      const waiting = ["armed", null];
      assert.deepEqual(yield* armStates(service), [waiting, waiting]);
      yield* writeFolder("first", { rawResult: "first thread speech" });
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "first"], waiting]);
      yield* tick();
      yield* tick(500);
      assert.equal((yield* service.listPendingDeliveries)[0]?.armId, a.armId);
      assert.deepEqual(yield* acknowledge, ["delivered", null]);
      yield* tick(250);
      assert.deepEqual(yield* service.listActiveArms, [b]);
      yield* writeFolder("second", { rawResult: "second thread speech" });
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "second"]]);
      assert.lengthOf(watches, 1);
    },
  );

  check(
    "reserves a recent live folder for the earlier waiting arm before the next scan",
    function* () {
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
    },
  );

  check("ignores unrelated files and prefers a new recording over an empty folder", function* () {
    const { service, homeDir, dir, writeFolder, tick } = yield* fixture();
    yield* service.arm({ target: draft("recording") });
    yield* tick();
    // The scan that arming requested can still run, and must not see this folder empty.
    yield* Effect.promise(async () => {
      const unrelated = NodePath.join(homeDir, "documents");
      await NodeFSP.mkdir(unrelated);
      await NodeFSP.writeFile(NodePath.join(unrelated, "notes.txt"), "notes");
      await NodeFSP.rename(unrelated, NodePath.join(dir, "documents"));
    });
    yield* tick();
    assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
    yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "empty")));
    yield* writeFolder("recording");
    yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "next")));
    yield* tick();
    assert.include((yield* service.listActiveArms)[0], {
      state: "bound",
      boundFolderId: "recording",
    });
  });

  check("keeps two concurrent bindings and their deliveries on distinct targets", function* () {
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
  });

  check("turns a native watcher hint into a scoped scan", function* () {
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
  });

  check("keeps scans available when the native watcher could not start", function* () {
    const { service, writeFolder, settle, deliveries } = yield* fixture({
      watcherFactory: () => {
        throw new Error("watch unavailable");
      },
    });
    const arm = yield* service.arm({ target: draft("fallback"), modeProfile: "raw" });
    assert.equal(arm.state, "armed");
    yield* writeFolder("fallback", { rawResult: "spoken" });
    yield* settle;
    assert.deepEqual(deliveries(), [[arm.target, "spoken"]]);
  });

  it.effect.each(["symlink", "missing after WAV"] as const)(
    "holds an initially empty folder on %s even when another recording is available",
    (change) =>
      run(function* () {
        const { service, dir, writeFolder, tick, events } = yield* fixture();
        yield* service.arm({ target: draft("lost"), modeProfile: "raw" });
        const folder = NodePath.join(dir, "initial");
        yield* Effect.promise(() => NodeFSP.mkdir(folder));
        yield* tick();
        const [bound] = yield* service.listActiveArms;
        if (!bound) return yield* Effect.die("Expected bound arm");
        assert.include(bound, { state: "bound", boundFolderId: "initial" });
        if (change === "missing after WAV") {
          const wav = NodePath.join(folder, "output.wav");
          yield* Effect.promise(() => NodeFSP.writeFile(wav, "wave"));
          yield* tick();
          yield* Effect.promise(() => NodeFSP.rm(wav));
          yield* tick();
        }
        yield* writeFolder("other", { rawResult: "unrelated" });
        yield* Effect.promise(async () => {
          await NodeFSP.rm(folder, { recursive: true });
          if (change === "symlink") await NodeFSP.symlink(NodePath.join(dir, "other"), folder);
        });
        yield* tick();
        assert.deepEqual(events.at(-1), {
          type: "arm-ended",
          arm: {
            ...bound,
            state: "held",
            reason: "The bound Superwhisper recording folder disappeared or changed.",
            failureCode:
              change === "symlink" ? "recording_folder_changed" : "recording_folder_missing",
          },
        });
        assert.deepEqual(yield* service.listActiveArms, []);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
      }),
  );

  check("holds the original binding when a folder disappears", function* () {
    const { service, dir, writeFolder, tick, events, closed } = yield* fixture();
    yield* writeFolder("lost");
    const arm = yield* service.arm({ target: draft("lost") });
    yield* Effect.promise(() => NodeFSP.rm(NodePath.join(dir, "lost"), { recursive: true }));
    yield* writeFolder("unrelated", { rawResult: "unrelated" });
    yield* tick(250);
    assert.deepEqual(yield* service.listActiveArms, []);
    assert.deepEqual(yield* service.listPendingDeliveries, []);
    assert.deepEqual(closed, [dir]);
    assert.deepInclude(events, {
      type: "arm-ended",
      arm: {
        ...arm,
        state: "held",
        reason: "The bound Superwhisper recording folder disappeared or changed.",
        failureCode: "recording_folder_missing",
      },
    });
  });

  check("holds a bound folder replaced by a symlink before reading its contents", function* () {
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
  });

  check(
    "expires a waiting arm by monotonic start time even when the wall clock moves backward",
    function* () {
      const { service, tick, events, jumpWall, dir, closed } = yield* fixture();
      yield* service.arm({ target: draft("idle") });
      jumpWall(-600_000);
      yield* tick(119_999);
      assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
      yield* tick(1);
      const ended = events.at(-1);
      assert.equal(ended?.type === "arm-ended" ? ended.arm.state : null, "expired");
      assert.deepEqual(closed, [dir]);
    },
  );

  it.effect.each([
    { seconds: 20, limitMs: 120_000 },
    { seconds: 1_200, limitMs: 240_000 },
  ])(
    "expires a recording of $seconds s after $limitMs ms without a write",
    ({ seconds, limitMs }) =>
      run(function* () {
        const { service, dir, speak, jumpWall, tick, ended } = yield* fixture();
        yield* speak("stalled", seconds);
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
        const reason = "The bound Superwhisper recording stopped making progress.";
        assert.deepEqual(ended(), ["expired", reason]);
      }),
  );

  check(
    "cancels before delivery or while pending and acknowledges only a matching delivery",
    function* () {
      const { service, writeFolder, tick, events, settle, deliveries, ended } = yield* fixture();
      const cancelled = yield* service.arm({ target: draft("cancel"), modeProfile: "raw" });
      yield* writeFolder("cancelled", { rawResult: "cancelled speech" });
      yield* tick();
      yield* tick();
      assert.isTrue((yield* service.cancel({ armId: cancelled.armId })).cancelled);
      yield* tick(500);
      assert.deepEqual(yield* service.listPendingDeliveries, []);
      assert.notInclude(JSON.stringify(events), "cancelled speech");

      const acknowledges = (input: { armId: string; deliveryId: string }) =>
        Effect.map(service.acknowledgeDelivery(input), ({ acknowledged }) => acknowledged);
      for (const id of ["cancelled", "delivered"]) {
        const { armId } = yield* service.arm({ target: draft(id), modeProfile: "raw" });
        yield* writeFolder(`pending-${id}`, { rawResult: "speech" });
        yield* settle;
        const [delivery] = yield* service.listPendingDeliveries;
        if (!delivery) return yield* Effect.die("Expected pending delivery");
        assert.isFalse(yield* acknowledges({ armId, deliveryId: "wrong" }));
        const input = { armId, deliveryId: delivery.deliveryId };
        if (id === "cancelled") assert.isTrue((yield* service.cancel(input)).cancelled);
        else assert.isTrue(yield* acknowledges(input));
        assert.isFalse(yield* acknowledges(input));
        assert.equal(ended()?.[0], id);
        yield* tick(500);
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        assert.deepEqual(yield* service.listActiveArms, []);
      }
      assert.lengthOf(deliveries(), 2);
    },
  );

  check<
    void,
    Effect.Error<ReturnType<typeof fixture>> | DesktopAppSettings.DesktopSettingsWriteError
  >("holds unsupported or missing roots, persists a trimmed override and clears it", function* () {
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
  });

  check("follows Superwhisper's app folder when it changes between captures", function* () {
    let parent: string | null = null;
    const { service, homeDir, dir, writeFolder, watches, settle, deliveries, acknowledge } =
      yield* fixture({ readAppFolderDirectory: async () => parent });
    parent = homeDir;

    const first = draft("first-folder");
    yield* service.arm({ target: first, modeProfile: "raw" });
    yield* writeFolder("first", { rawResult: "first capture" });
    yield* settle;
    assert.deepEqual(deliveries(), [[first, "first capture"]]);
    assert.deepEqual(yield* acknowledge, ["delivered", null]);

    parent = NodePath.join(homeDir, "Moved");
    const movedRecordingsDir = NodePath.join(parent, "superwhisper", "recordings");
    yield* Effect.promise(() => NodeFSP.mkdir(movedRecordingsDir, { recursive: true }));
    const second = draft("second-folder");
    assert.equal((yield* service.arm({ target: second, modeProfile: "raw" })).state, "armed");
    assert.deepEqual(watches, [dir, movedRecordingsDir]);

    const folder = NodePath.join(movedRecordingsDir, "second");
    yield* Effect.promise(() => NodeFSP.mkdir(folder));
    assert.isTrue(yield* detects(service));
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wave");
      await NodeFSP.writeFile(NodePath.join(folder, "meta.json"), '{"rawResult":"second capture"}');
    });
    yield* settle;
    assert.deepEqual(deliveries(), [
      [first, "first capture"],
      [second, "second capture"],
    ]);
  });

  check(
    "never re-binds a cancelled recent recording to a newly armed thread while it keeps processing",
    function* () {
      const { service, writeFolder, replaceMeta, tick, settle, deliveries } = yield* fixture();
      const first = yield* service.arm({ target: thread("first"), modeProfile: "formatted" });
      yield* writeFolder("cancelled", { rawResult: "first speech" });
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "cancelled"]]);
      assert.isTrue((yield* service.cancel({ armId: first.armId })).cancelled);

      const second = yield* service.arm({ target: thread("second"), modeProfile: "formatted" });
      assert.include(second, { state: "armed", boundFolderId: null });
      yield* replaceMeta("cancelled", { rawResult: "first speech", llmResult: "First speech." });
      yield* tick();
      yield* tick(500);
      assert.deepEqual(yield* service.listPendingDeliveries, []);
      assert.deepEqual(yield* service.listActiveArms, [second]);

      yield* writeFolder("fresh", { rawResult: "second speech", llmResult: "Second speech." });
      yield* settle;
      assert.deepEqual(deliveries(), [[second.target, "Second speech."]]);
    },
  );

  check(
    "persists consumed recordings and lastAutoSent across restarts and ignores corrupt ledgers",
    function* () {
      const { homeDir } = yield* fixture();
      const stateFilePath = NodePath.join(homeDir, "state", "superwhisper-consumed.json");
      const shared = { homeDir, stateFilePath };
      const firstRun = Effect.gen(function* () {
        const { service, writeFolder, settle, acknowledge, deliveries } = yield* fixture(shared);
        const { target } = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
        yield* writeFolder("sent-once", { rawResult: "spoken once" });
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "spoken once"]]);
        assert.deepEqual(yield* acknowledge, ["delivered", null]);
      });
      yield* Effect.scoped(firstRun);
      const file = yield* Effect.promise(() => NodeFSP.readFile(stateFilePath, "utf8"));
      const { version, lastAutoSent } = JSON.parse(file);
      assert.equal(version, 1);
      assert.include(lastAutoSent, { folderId: "sent-once", outcome: "delivered" });
      assert.isString(lastAutoSent.consumedAt);

      const secondRun = Effect.gen(function* () {
        const { service, replaceMeta, settle } = yield* fixture(shared);
        const arm = yield* service.arm({ target: thread("second"), modeProfile: "formatted" });
        assert.include(arm, { state: "armed", boundFolderId: null });
        yield* replaceMeta("sent-once", { rawResult: "spoken once", llmResult: "Spoken once." });
        yield* settle;
        assert.deepEqual(yield* service.listPendingDeliveries, []);
        assert.equal((yield* service.listActiveArms)[0]?.state, "armed");
      });
      yield* Effect.scoped(secondRun);

      yield* Effect.promise(() => NodeFSP.writeFile(stateFilePath, "{corrupt json", "utf8"));
      const { service, writeFolder, jumpWall, settle, deliveries } = yield* fixture(shared);
      // Without its ledger, only the time since it finished keeps the sent recording out.
      jumpWall(60_000);
      const { target } = yield* service.arm({ target: thread("recovered"), modeProfile: "raw" });
      jumpWall(-60_000);
      yield* writeFolder("after-corrupt", { rawResult: "fresh after corrupt" });
      yield* settle;
      assert.deepEqual(deliveries(), [[target, "fresh after corrupt"]]);
    },
  );

  check(
    "leaves a recording unused when the app quits before its words are confirmed",
    function* () {
      const { homeDir } = yield* fixture();
      const stateFilePath = NodePath.join(homeDir, "consumed.json");
      const shared = { homeDir, stateFilePath };
      const firstRun = Effect.gen(function* () {
        const { service, writeFolder, settle, deliveries } = yield* fixture(shared);
        yield* service.arm({ target: thread("first"), modeProfile: "raw" });
        yield* writeFolder("handed-over", { rawResult: "spoken once" });
        yield* settle;
        assert.lengthOf(deliveries(), 1);
        // While the app still runs, nobody else gets it, and it is not handed over twice.
        yield* service.arm({ target: thread("other"), modeProfile: "formatted" });
        yield* settle;
        assert.lengthOf(deliveries(), 1);
        assert.isFalse(yield* detects(service));
      });
      yield* Effect.scoped(firstRun);
      const ledger = yield* Effect.promise(() =>
        NodeFSP.readFile(stateFilePath, "utf8").catch(() => ""),
      );
      assert.notInclude(ledger, "handed-over");

      const { service, replaceMeta, settle, deliveries, acknowledge } = yield* fixture(shared);
      const { target } = yield* service.arm({ target: thread("first"), modeProfile: "formatted" });
      yield* replaceMeta("handed-over", { rawResult: "spoken once", llmResult: "Spoken once." });
      yield* settle;
      assert.deepEqual(deliveries(), [[target, "Spoken once."]]);
      assert.deepEqual(yield* acknowledge, ["delivered", null]);
      const saved = yield* Effect.promise(() => NodeFSP.readFile(stateFilePath, "utf8"));
      assert.include(JSON.parse(saved).lastAutoSent, {
        folderId: "handed-over",
        outcome: "delivered",
      });
    },
  );

  check(
    "gives nobody a recording that was cancelled before its words were confirmed",
    function* () {
      const { homeDir } = yield* fixture();
      const stateFilePath = NodePath.join(homeDir, "consumed.json");
      const { service, writeFolder, replaceMeta, settle, deliveries } = yield* fixture({
        homeDir,
        stateFilePath,
      });
      const { armId } = yield* service.arm({ target: thread("first"), modeProfile: "raw" });
      yield* writeFolder("cancelled", { rawResult: "not wanted" });
      yield* settle;
      yield* service.arm({ target: thread("second"), modeProfile: "formatted" });
      assert.isTrue((yield* service.cancel({ armId })).cancelled);
      yield* service.arm({ target: thread("third"), modeProfile: "formatted" });
      yield* replaceMeta("cancelled", { rawResult: "not wanted", llmResult: "Not wanted." });
      yield* settle;
      assert.lengthOf(deliveries(), 1);
      const ledger = yield* Effect.promise(() => NodeFSP.readFile(stateFilePath, "utf8"));
      assert.include(JSON.parse(ledger).entries.at(-1), {
        folderId: "cancelled",
        outcome: "cancelled",
      });
    },
  );

  check("gives a waiting thread nothing when another's recording is renamed", function* () {
    const { service, dir, writeFolder, replaceMeta, settle, tick, deliveries } = yield* fixture();
    yield* service.arm({ target: thread("first") });
    const { target } = yield* service.arm({ target: thread("second") });
    yield* writeFolder("first");
    yield* tick();
    assert.deepEqual(yield* armStates(service), [
      ["bound", "first"],
      ["armed", null],
    ]);
    yield* Effect.promise(() =>
      NodeFSP.rename(NodePath.join(dir, "first"), NodePath.join(dir, "renamed")),
    );
    yield* replaceMeta("renamed", { rawResult: "first words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(deliveries(), []);
    yield* writeFolder("second", { rawResult: "second words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(deliveries(), [[target, "second words"]]);
  });

  it.effect.each(["still there", "gone", "moved with its recordings"] as const)(
    "follows Superwhisper to a new folder during a wait when the old one is %s",
    (old) =>
      run(function* () {
        let parent: string | null = null;
        const { service, homeDir, dir, writeFinished, tick, settle, deliveries } = yield* fixture({
          readAppFolderDirectory: async () => parent,
        });
        yield* writeFinished("history", { rawResult: "old words", modeName: "Voice" }, 5_000);
        const { target } = yield* service.arm({ target: thread("waiting") });
        yield* tick();

        const moved = NodePath.join(homeDir, "Moved", "superwhisper", "recordings");
        yield* Effect.promise(async () => {
          if (old === "moved with its recordings") {
            await NodeFSP.mkdir(NodePath.dirname(moved), { recursive: true });
            await NodeFSP.rename(dir, moved);
            return;
          }
          const history = NodePath.join(moved, "earlier");
          await NodeFSP.mkdir(history, { recursive: true });
          for (const [file, data] of [
            ["output.wav", "wave"],
            ["meta.json", '{"rawResult":"older words","modeName":"Voice"}'],
          ] as const) {
            await NodeFSP.writeFile(NodePath.join(history, file), data);
            await NodeFSP.utimes(NodePath.join(history, file), 1_000, 1_000);
          }
          if (old === "gone") await NodeFSP.rm(dir, { recursive: true });
        });
        parent = NodePath.join(homeDir, "Moved");
        yield* tick(5_000);
        yield* tick(5_000);
        yield* Effect.promise(async () => {
          const folder = NodePath.join(moved, "fresh");
          await NodeFSP.mkdir(folder);
          await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), "wave");
          await NodeFSP.writeFile(
            NodePath.join(folder, "meta.json"),
            '{"rawResult":"new words","modeName":"Voice"}',
          );
        });
        yield* settle;
        assert.deepEqual(deliveries(), [[target, "new words"]]);
      }),
  );

  check("keeps waiting in its folder while Superwhisper's setting cannot be read", function* () {
    const { homeDir } = yield* fixture();
    let isReadable = true;
    const { service, settle, tick, deliveries } = yield* fixture({
      homeDir,
      readAppFolderDirectory: async () => {
        if (!isReadable) throw new Error("Timed out");
        return NodePath.join(homeDir, "Chosen");
      },
    });
    const chosen = NodePath.join(homeDir, "Chosen", "superwhisper", "recordings");
    yield* Effect.promise(() => NodeFSP.mkdir(chosen, { recursive: true }));
    const { target } = yield* service.arm({ target: thread("waiting") });
    isReadable = false;
    yield* tick(10_000);
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(chosen, "mine"));
      await NodeFSP.writeFile(NodePath.join(chosen, "mine", "output.wav"), "wave");
      await NodeFSP.writeFile(
        NodePath.join(chosen, "mine", "meta.json"),
        '{"rawResult":"my words","modeName":"Voice"}',
      );
    });
    yield* settle;
    assert.deepEqual(deliveries(), [[target, "my words"]]);
  });

  check("never takes an import of the same size for Jarvis's while Jarvis is off", function* () {
    const { service, speak, importAudio, tick, settle, deliveries } = yield* fixture({
      autoRetranscribe: Effect.succeed("off"),
    });
    const { target } = yield* service.arm({ target: thread("a") });
    yield* speak("one", 300, "my words");
    yield* settle;
    yield* importAudio("unrelated", 300, "someone else's words");
    yield* settle;
    yield* tick(2_000);
    assert.deepEqual(deliveries(), [[target, "my words"]]);
  });

  it.effect.each([
    { ending: "delivered", code: undefined },
    { ending: "cancelled", code: "cancelled_by_person" },
    { ending: "expired_no_recording", code: "no_recording_started" },
    { ending: "root_unavailable", code: "recordings_folder_unavailable" },
    { ending: "expired_stalled", code: "recording_stalled" },
    { ending: "held_recording_lost", code: "recording_folder_missing" },
    { ending: "app_quit", code: "app_closed" },
  ] as const)("logs $ending once with its code, without any words", ({ ending, code }) =>
    Effect.gen(function* () {
      const { lines, endings, layer } = logCollector();
      const play = Effect.gen(function* () {
        const { service, dir, writeFolder, tick, settle, acknowledge } = yield* fixture();
        const { armId } = yield* service.arm({
          target: { ...thread("secret thread"), label: "secret label" } as SuperwhisperTarget,
        });
        if (ending === "delivered") {
          yield* writeFolder("recording", {
            rawResult: "secret words",
            llmResult: "secret text",
            modeName: "secret mode",
          });
          yield* settle;
          yield* acknowledge;
        } else if (ending === "cancelled") {
          yield* service.cancel({ armId });
        } else if (ending === "root_unavailable") {
          yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true }));
          yield* tick(120_000);
        } else if (ending === "expired_no_recording") {
          yield* tick(120_000);
        } else if (ending !== "app_quit") {
          yield* writeFolder("recording");
          yield* tick();
          if (ending === "expired_stalled") yield* tick(120_000);
          else
            yield* Effect.promise(() =>
              NodeFSP.rm(NodePath.join(dir, "recording"), { recursive: true }),
            );
          yield* tick();
        }
      });
      yield* Effect.scoped(play).pipe(Effect.provide(layer));
      assert.deepEqual(endings(), [ending]);
      const logged = lines.find(({ message }) => message === "recording capture ended");
      assert.equal(logged?.failureCode, code);
      assert.notInclude(JSON.stringify(lines), "secret");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const HOLD_MS = 600_000;
  const withLosses = Effect.fnUntraced(function* (homeDir?: string) {
    const home = homeDir ?? (yield* fixture()).homeDir;
    const lossFilePath = NodePath.join(home, "losses.json");
    const run = yield* fixture({ homeDir: home, lossFilePath, appVersion: "1.2.3" });
    return {
      ...run,
      savedLosses: Effect.promise(() => NodeFSP.readFile(lossFilePath, "utf8")),
      /** What can be reported once the wait for a later capture is over. */
      lostLater: Effect.suspend(() => {
        run.jumpWall(HOLD_MS);
        return Effect.map(run.service.listLosses, (losses) =>
          losses.map(({ failureCode, phase, hadAudio }) => [failureCode, phase, hadAudio]),
        );
      }),
    };
  });
  const secretThread = { ...thread("thread-1"), label: "secret title" } as SuperwhisperTarget;

  it.effect.each([
    { change: "removed", code: "recording_folder_missing", phase: "recording" },
    { change: "replaced", code: "recording_folder_changed", phase: "recording" },
    { change: "silent", code: "recording_stalled", phase: "recording" },
    { change: "broken", code: "recording_file_invalid", phase: "recording" },
  ] as const)(
    "reports a $change recording after ten minutes, without anything private",
    ({ change, code, phase }) =>
      run(function* () {
        const run = yield* withLosses();
        const { service, dir, speak, startFolder, tick, jumpWall, savedLosses, lostLater } = run;
        const { armId } = yield* service.arm({ target: secretThread });
        const folder = NodePath.join(dir, "secret folder");
        if (change === "broken") {
          yield* startFolder("secret folder");
          yield* tick();
          yield* Effect.promise(() => NodeFSP.symlink(dir, NodePath.join(folder, "output.wav")));
        } else {
          yield* speak("secret folder", 20);
          yield* tick();
          yield* Effect.promise(async () => {
            if (change !== "silent") await NodeFSP.rename(folder, `${folder} moved`);
            if (change === "replaced") await NodeFSP.mkdir(folder);
          });
        }
        yield* change === "silent" ? tick(600_000) : tick();
        assert.deepEqual(yield* service.listActiveArms, []);
        const saved = yield* savedLosses;
        assert.notInclude(saved, "secret");
        assert.notInclude(saved, dir);
        jumpWall(HOLD_MS / 2);
        assert.deepEqual(yield* service.listLosses, []);
        assert.deepEqual(yield* lostLater, [[code, phase, true]]);
        const [loss] = yield* service.listLosses;
        assert.deepInclude(loss, {
          captureId: armId,
          environmentId: EnvironmentId.make("test-environment"),
          threadId: "thread-1",
          appVersion: "1.2.3",
          deliveryId: null,
        });
        assert.isAtLeast(loss!.ageMs, HOLD_MS);
        assert.notProperty(loss, "recording");
        yield* service.forgetLosses({ captureIds: [armId] });
        assert.deepEqual(yield* service.listLosses, []);
        assert.notInclude(yield* savedLosses, armId);
      }),
  );

  it.effect.each(["delivered", "cancelled", "no recording", "cancelled before audio"] as const)(
    "keeps no loss for a capture that ended as %s",
    (ending) =>
      run(function* () {
        const run = yield* withLosses();
        const { service, dir, speak, startFolder, tick, settle, acknowledge, lostLater } = run;
        const { armId } = yield* service.arm({ target: secretThread });
        if (ending === "delivered") {
          yield* speak("recording", 20, "words");
          yield* settle;
          assert.deepEqual(yield* acknowledge, ["delivered", null]);
        } else if (ending === "cancelled") {
          yield* speak("recording", 20);
          yield* tick();
          yield* service.cancel({ armId });
        } else if (ending === "no recording") {
          yield* tick(120_000);
        } else {
          yield* startFolder("recording");
          yield* tick();
          run.jumpWall(10_000);
          yield* Effect.promise(() => NodeFSP.rmdir(NodePath.join(dir, "recording")));
          yield* tick();
        }
        assert.deepEqual(yield* service.listActiveArms, []);
        assert.deepEqual(yield* lostLater, []);
      }),
  );

  check("drops a loss once a later capture gets the words of its recording", function* () {
    const run = yield* withLosses();
    const { service, speak, replaceMeta, tick, settle, acknowledge, lostLater } = run;
    yield* service.arm({ target: secretThread });
    yield* speak("recording", 20);
    yield* tick();
    yield* tick(600_000);
    assert.deepEqual(yield* service.listActiveArms, []);
    yield* service.arm({ target: secretThread });
    yield* replaceMeta("recording", { rawResult: "late words", modeName: "Voice" });
    yield* settle;
    assert.deepEqual(yield* acknowledge, ["delivered", null]);
    assert.deepEqual(yield* lostLater, []);
  });

  it.effect.each([
    { had: "no transcript", code: "app_closed", lost: [["app_closed", "recording", true]] },
    {
      had: "a transcript",
      code: "app_closed",
      lost: [["delivery_unacknowledged", "delivering", true]],
    },
    { had: "a transcript", code: null, lost: [] },
  ] as const)(
    "after a restart, a capture with $had that the app calls $code is settled once",
    ({ had, code, lost }) =>
      run(function* () {
        const { homeDir } = yield* fixture();
        const armId = yield* Effect.scoped(
          Effect.gen(function* () {
            const { service, speak, settle } = yield* withLosses(homeDir);
            const arm = yield* service.arm({ target: secretThread });
            yield* speak("recording", 20, had === "a transcript" ? "words" : undefined);
            yield* settle;
            // A reloaded window must not end what still goes on.
            yield* service.settleInterrupted({ armId: arm.armId, failureCode: "app_closed" });
            return arm.armId;
          }),
        );
        const { service, lostLater } = yield* withLosses(homeDir);
        assert.deepEqual(yield* lostLater, []);
        yield* service.settleInterrupted({ armId, failureCode: code });
        yield* service.settleInterrupted({ armId, failureCode: "app_closed" });
        assert.deepEqual(
          yield* lostLater,
          lost.map((loss) => [...loss]),
        );
      }),
  );

  it.effect.each(["missing", "refused"] as const)(
    "reports a %s recordings folder at once as something only a person can fix",
    (problem) =>
      run(function* () {
        // The superuser can list any folder.
        if (problem === "refused" && process.getuid?.() === 0) return;
        const { service, dir, tick } = yield* withLosses();
        yield* service.arm({ target: secretThread });
        yield* Effect.promise(() =>
          problem === "missing" ? NodeFSP.rm(dir, { recursive: true }) : NodeFSP.chmod(dir, 0),
        );
        yield* tick(120_000);
        const late = yield* service.arm({ target: draft("another") });
        if (problem === "refused") yield* Effect.promise(() => NodeFSP.chmod(dir, 0o700));
        const code =
          problem === "missing" ? "recordings_folder_unavailable" : "macos_access_missing";
        assert.include(late, { state: "held", failureCode: code });
        assert.deepEqual(
          (yield* service.listLosses).map(({ failureCode, phase }) => [failureCode, phase]),
          [
            [code, "waiting"],
            [code, "setup"],
          ],
        );
      }),
  );

  check("logs when the used recordings cannot be saved", function* () {
    const { homeDir } = yield* fixture();
    const blocked = NodePath.join(homeDir, "blocked");
    yield* Effect.promise(() => NodeFSP.writeFile(blocked, ""));
    const { lines, layer } = logCollector();
    yield* Effect.gen(function* () {
      const { service, writeFolder, settle, acknowledge } = yield* fixture({
        homeDir,
        stateFilePath: NodePath.join(blocked, "consumed.json"),
      });
      yield* service.arm({ target: thread("a") });
      yield* writeFolder("recording", { rawResult: "words", modeName: "Voice" });
      yield* settle;
      assert.deepEqual(yield* acknowledge, ["delivered", null]);
    }).pipe(Effect.provide(layer));
    assert.isTrue(lines.some(({ message }) => message === "could not save the used recordings"));
  });

  check(
    "detects a recording from its empty folder until an abandoned one goes stale",
    function* () {
      const { service, dir, watches, jumpWall } = yield* fixture();
      assert.isFalse(yield* detects(service));
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "started")));
      assert.isTrue(yield* detects(service));
      jumpWall(60_000);
      assert.isFalse(yield* detects(service));
      assert.deepEqual(watches, []);
      assert.deepEqual(yield* service.listActiveArms, []);
    },
  );

  check("detects transcription but not a finished recording", function* () {
    const { service, writeFolder, replaceMeta, jumpWall } = yield* fixture();
    yield* writeFolder("dictated", { rawResult: "", modeName: "Default" });
    assertDetected(yield* service.detectRecording, {});
    yield* replaceMeta("dictated", {
      rawResult: "awaiting formatting",
      modeName: "Default",
      languageModelName: "Synthetic model",
    });
    assertDetected(yield* service.detectRecording, { stopped: true });
    // The recording has stopped, so formatting that never arrives does not hold Enter for long.
    jumpWall(180_000);
    assert.isFalse(yield* detects(service));
    jumpWall(-180_000);
    yield* replaceMeta("dictated", { rawResult: "done", modeName: "Voice" });
    assert.isFalse(yield* detects(service));
  });

  check("ignores an unfinished folder once a newer recording exists", function* () {
    const { service, dir, writeFolder, jumpWall } = yield* fixture();
    yield* writeFolder("abandoned");
    jumpWall(60_000);
    assert.isTrue(yield* detects(service));
    // Repeat until the filesystem clock orders the two folders.
    const birth = (id: string) => Effect.promise(() => folderTime(NodePath.join(dir, id)));
    const abandoned = yield* birth("abandoned");
    for (let index = 0; ; index += 1) {
      yield* writeFolder(`newer-${index}`, { rawResult: "done", modeName: "Voice" });
      if ((yield* birth(`newer-${index}`)) > abandoned) break;
    }
    assert.isFalse(yield* detects(service));
  });

  check(
    "offers a running recording that another capture awaits or holds, until it ends",
    function* () {
      const { service, startFolder, speak, replaceMeta, importAudio, tick, settle } =
        yield* fixture(ready);
      yield* service.arm({ target: thread("a") });
      assert.isFalse(yield* detects(service));
      yield* startFolder("one");
      assert.deepEqual(yield* service.detectRecording, found({ taken: true }));
      yield* tick();
      assert.deepEqual(yield* armStates(service), [["bound", "one"]]);
      assert.deepEqual(yield* service.detectRecording, found({ taken: true }));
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

      yield* speak("two", 20);
      const bound = yield* service.arm({ target: thread("b") });
      assert.equal(bound.boundFolderId, "two");
      assert.isTrue(yield* detects(service));
      // Cancelled while it runs, it can be armed again, but not once its words are known.
      yield* service.cancel({ armId: bound.armId });
      assert.isTrue(yield* detects(service));
      yield* replaceMeta("two", { rawResult: "two", languageModelName: "Synthetic model" });
      assert.isFalse(yield* detects(service));
    },
  );

  it.effect.each([
    { name: "a retry", seconds: 300 },
    { name: "a short Jarvis clip", seconds: 5 },
  ])("never captures $name for a waiting arm", ({ seconds }) =>
    run(function* () {
      const { service, dir, speak, importAudio, tick, settle, deliveries } = yield* fixture(ready);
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
  );

  it.effect.each([
    { outcome: "never starts", holdMs: 90_000 },
    { outcome: "is switched off", holdMs: 2_000 },
    { outcome: "disappears", holdMs: 0 },
    { outcome: "is empty", holdMs: 0 },
    { outcome: "stalls", holdMs: 120_000 },
    { outcome: "is ambiguous", holdMs: 0 },
    { outcome: "takes too long", holdMs: 1_200_000 },
    { outcome: "was half of a longer one", holdMs: 90_000 },
  ] as const)("sends the first transcript once when the retry $outcome", ({ outcome, holdMs }) =>
    run(function* () {
      let jarvis: "off" | "busy" | "ready" = "ready";
      const { service, dir, speak, importAudio, tick, settle, holdsFor, deliveries, acknowledge } =
        yield* fixture({ autoRetranscribe: Effect.sync(() => jarvis) });
      const target = thread("a");
      yield* service.arm({ target });
      yield* speak("one", 300, "first pass");
      yield* settle;
      if (outcome === "is switched off") jarvis = "off";
      else if (outcome === "takes too long") jarvis = "busy";
      else if (outcome !== "never starts") {
        const empty = { rawResult: "", duration: 300_000, processingTime: 5_000 };
        yield* importAudio("again", 300, outcome === "is empty" ? empty : undefined);
        yield* tick();
      }
      if (outcome === "disappears") {
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(dir, "again"), { recursive: true }));
      }
      if (outcome === "was half of a longer one") yield* importAudio("again", 400, "not mine");
      if (outcome === "is ambiguous") yield* importAudio("again-2", 300);
      if (holdMs > 0) yield* holdsFor(holdMs);
      else yield* outcome === "is empty" ? settle : tick();
      assert.deepEqual(deliveries(), [[target, "first pass"]]);
      const cause =
        outcome === "is ambiguous"
          ? "could belong to another recording of the same size."
          : "from Jarvis never arrived.";
      const reason = `Only the first transcript was used: the full one ${cause}`;
      assert.deepEqual(yield* acknowledge, ["expired", reason]);

      yield* service.arm({ target: thread("b") });
      yield* importAudio("late", 300, "late retry");
      yield* settle;
      assert.lengthOf(deliveries(), 1);
      assert.deepEqual(yield* armStates(service), [["armed", null]]);
    }),
  );

  check("ignores a late retry after a restart", function* () {
    const { homeDir } = yield* fixture();
    const shared = { ...ready, homeDir, stateFilePath: NodePath.join(homeDir, "consumed.json") };
    const firstRun = Effect.gen(function* () {
      const { service, speak, tick, settle, deliveries } = yield* fixture(shared);
      yield* service.arm({ target: thread("a") });
      yield* speak("one", 300, "first pass");
      yield* settle;
      yield* tick(90_000);
      assert.lengthOf(deliveries(), 1);
    });
    yield* Effect.scoped(firstRun);
    const { service, importAudio, jumpWall, settle, deliveries } = yield* fixture(shared);
    yield* importAudio("running", 300);
    jumpWall(60_000);
    yield* service.arm({ target: thread("b") });
    yield* importAudio("running", 300, "late retry");
    yield* importAudio("later", 300, "later retry");
    yield* settle;
    assert.deepEqual(yield* armStates(service), [["armed", null]]);
    assert.deepEqual(deliveries(), []);
  });

  check("starts the next arm's timeout once no earlier capture is unfinished", function* () {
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
  });

  check(
    "cancels a recording that waits for its retry and leaves the next arm waiting",
    function* () {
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
    },
  );

  it.effect.each([
    { seconds: 270, jarvis: "ready", waitMs: 0 },
    { seconds: 270.01, jarvis: "ready", waitMs: 90_000 },
    { seconds: 270, jarvis: "off", waitMs: 0 },
    { seconds: 300, jarvis: "off", waitMs: 2_000 },
  ] as const)(
    "holds a $seconds s recording for $waitMs ms while the retry is $jarvis",
    ({ seconds, jarvis, waitMs }) =>
      run(function* () {
        const { service, speak, settle, holdsFor, deliveries, acknowledge } = yield* fixture({
          autoRetranscribe: Effect.succeed(jarvis),
        });
        yield* service.arm({ target: thread("a") });
        yield* speak("one", seconds, "first pass");
        yield* settle;
        if (waitMs > 0) yield* holdsFor(waitMs);
        assert.lengthOf(deliveries(), 1);
        const isWarned = seconds > 270 && jarvis === "ready";
        assert.equal((yield* acknowledge)?.[0], isWarned ? "expired" : "delivered");
      }),
  );

  check("times a retry by when it was spoken", function* () {
    const { service, dir, speak, importAudio, settle } = yield* fixture(ready);
    yield* service.arm({ target: thread("a") });
    yield* speak("one", 300, "first pass");
    yield* settle;
    yield* service.arm({ target: thread("b") });
    yield* importAudio("again", 300, {
      rawResult: "final",
      modeName: "Voice",
      duration: 300_000,
      segments: [{ text: "final", start: 200, end: 201 }],
    });
    yield* settle;
    const [delivery] = yield* service.listPendingDeliveries;
    const birth = yield* Effect.promise(() => folderTime(NodePath.join(dir, "one")));
    assert.equal(delivery?.text, "final");
    assert.closeTo(delivery?.recordingEndedAtMs ?? 0, birth + 300_300, 1);
    assert.deepEqual(delivery?.timeline, {
      recordingStartedAtMs: Math.round(birth + 300),
      segments: [{ text: "final", startMs: 200_000, endMs: 201_000 }],
    });
    // Written again, the import no longer looks like one, but its words were sent.
    yield* speak("again", 300, "final");
    yield* settle;
    assert.deepEqual((yield* armStates(service))[1], ["armed", null]);
  });

  check("reports no recording without a recordings folder", function* () {
    const { service } = yield* fixture({ platform: "linux" });
    assert.isFalse(yield* detects(service));
  });

  check("closes the watcher on scope finalization even with an armed target", function* () {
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
  });

  it.effect.each([
    { older: "one", newer: "two" },
    { older: "two", newer: "one" },
  ])(
    "takes the older of two recordings whose first files arrive in one scan ($older, then $newer)",
    ({ older, newer }) =>
      run(function* () {
        const { service, dir, speak, settle, deliveries } = yield* fixture();
        // Hidden until both are there, so that no scan can see only one of them.
        yield* speak(`.${older}`, 10, "older");
        const a = yield* service.arm({ target: thread("a") });
        const b = yield* service.arm({ target: thread("b") });
        yield* speak(`.${newer}`, 10, "newer");
        yield* Effect.promise(async () => {
          for (const id of [older, newer]) {
            await NodeFSP.rename(NodePath.join(dir, `.${id}`), NodePath.join(dir, id));
          }
        });
        const olderBirth = yield* Effect.promise(() => folderTime(NodePath.join(dir, older)));
        const realStats = MetaParser.readPathStats;
        using _order = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
          const result = await realStats(path);
          if (path === NodePath.join(dir, newer) && result.kind === "ready") {
            result.stats.birthtimeMs = Math.max(result.stats.birthtimeMs, olderBirth + 10);
          }
          return result;
        });
        yield* settle;
        yield* settle;
        assert.deepEqual(deliveries(), [
          [a.target, "older"],
          [b.target, "newer"],
        ]);
      }),
    { concurrent: false },
  );

  checkSerial(
    "early-exits newest-first in detectRecording across 55 historical folders and reuses stat-validated caches into arm",
    function* () {
      const baseMs = 1_800_000_000_000;
      let wallMs = baseMs + 25_000;
      const { service, dir } = yield* fixture({
        nowWallIso: () => DateTime.formatIso(DateTime.makeUnsafe(wallMs)),
        nowFsMs: settledFsNow,
      });
      const modesDir = NodePath.resolve(dir, "..", "modes");
      const births = new Map<string, { readonly birthMs: number; readonly mtimeMs: number }>();
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(modesDir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(modesDir, "voice.json"),
          JSON.stringify({ name: "Voice", key: "voice", languageModelID: "" }),
        );
        await NodeFSP.writeFile(
          NodePath.join(modesDir, "custom.json"),
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "claude" }),
        );
        const audio = wav(15);
        for (let i = 55; i >= 1; i -= 1) {
          const tsMs = baseMs - i * 170_000;
          const id = String(Math.floor(tsMs / 1_000));
          const folder = NodePath.join(dir, id);
          await NodeFSP.mkdir(folder);
          await NodeFSP.writeFile(NodePath.join(folder, "output.wav"), audio);
          const wavTime = (tsMs + 15_300) / 1_000;
          await NodeFSP.utimes(NodePath.join(folder, "output.wav"), wavTime, wavTime);
          await NodeFSP.writeFile(
            NodePath.join(folder, "meta.json"),
            JSON.stringify({
              rawResult: `history-${i}`,
              result: `history-${i}`,
              modeName: "Voice",
              duration: 15_000,
              processingTime: 500,
            }),
          );
          const metaTime = (tsMs + 16_000) / 1_000;
          await NodeFSP.utimes(NodePath.join(folder, "meta.json"), metaTime, metaTime);
          births.set(folder, { birthMs: tsMs, mtimeMs: tsMs + 16_000 });
        }
      });

      const realReadPathStats = MetaParser.readPathStats;
      using _stats = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
        const result = await realReadPathStats(path);
        const simulated = births.get(path);
        if (simulated !== undefined && result.kind === "ready") {
          result.stats.birthtimeMs = simulated.birthMs;
          result.stats.mtimeMs = simulated.mtimeMs;
        }
        return result;
      });
      using reads = vi.spyOn(MetaParser, "readRecordingFiles");
      using modeReads = vi.spyOn(RootResolver, "readSuperwhisperModeHintsWithStats");

      // Cold detectRecording inspects only 1 newest finished folder out of 55.
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);
      assert.equal(modeReads.mock.calls.length, 1);

      // Warm detectRecording reuses both finished-folder and mode-hints caches (0 file reads).
      reads.mockClear();
      modeReads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 0);
      assert.equal(modeReads.mock.calls.length, 0);

      // Arming right after detectRecording reuses the cached newest finished folder and mode hints.
      const waitingArm = yield* service.arm({ target: draft("after-finished") });
      assert.equal(waitingArm.state, "armed");
      assert.equal(reads.mock.calls.length, 0);
      assert.equal(modeReads.mock.calls.length, 0);
      yield* service.cancel({ armId: waitingArm.armId });

      // Add a live recording plus a newer stray empty folder; detectRecording only reads those 2.
      const activeId = String(Math.floor(baseMs / 1_000));
      const strayId = String(Math.floor((baseMs + 2_000) / 1_000));
      yield* Effect.promise(async () => {
        const activeFolder = NodePath.join(dir, activeId);
        await NodeFSP.mkdir(activeFolder);
        await NodeFSP.writeFile(NodePath.join(activeFolder, "output.wav"), wav(15));
        const activeWrite = (baseMs + 15_300) / 1_000;
        await NodeFSP.utimes(NodePath.join(activeFolder, "output.wav"), activeWrite, activeWrite);
        await NodeFSP.writeFile(
          NodePath.join(activeFolder, "meta.json"),
          JSON.stringify(EARLY_META),
        );
        await NodeFSP.utimes(NodePath.join(activeFolder, "meta.json"), activeWrite, activeWrite);
        births.set(activeFolder, { birthMs: baseMs, mtimeMs: baseMs + 15_300 });

        const strayFolder = NodePath.join(dir, strayId);
        await NodeFSP.mkdir(strayFolder);
        births.set(strayFolder, { birthMs: baseMs + 2_000, mtimeMs: baseMs + 2_000 });
      });

      reads.mockClear();
      modeReads.mockClear();
      assertDetected(yield* service.detectRecording, {});
      assert.equal(reads.mock.calls.length, 2);
      assert.equal(modeReads.mock.calls.length, 0);

      // Immediately arming after Enter binds activeId without re-reading the 55 historical folders.
      reads.mockClear();
      modeReads.mockClear();
      const boundArm = yield* service.arm({ target: draft("enter-bound") });
      assert.include(boundArm, { state: "bound", boundFolderId: activeId });
      assert.isAtMost(reads.mock.calls.length, 2);
      assert.equal(modeReads.mock.calls.length, 0);
      yield* service.cancel({ armId: boundArm.armId });

      // Clock-skew safety: a folder whose numeric ID is 60 s earlier (inside FOLDER_CLOCK_SKEW_MS)
      // but whose filesystem birthtime is strictly newer is still discovered and wins.
      const skewedId = String(Math.floor((baseMs - 60_000) / 1_000));
      yield* Effect.promise(async () => {
        const skewedFolder = NodePath.join(dir, skewedId);
        await NodeFSP.mkdir(skewedFolder);
        await NodeFSP.writeFile(NodePath.join(skewedFolder, "output.wav"), wav(10));
        const skewedWrite = (baseMs + 20_300) / 1_000;
        await NodeFSP.utimes(NodePath.join(skewedFolder, "output.wav"), skewedWrite, skewedWrite);
        await NodeFSP.writeFile(
          NodePath.join(skewedFolder, "meta.json"),
          JSON.stringify({
            rawResult: "awaiting llm",
            modeName: "Custom",
            languageModelName: "Model",
          }),
        );
        await NodeFSP.utimes(NodePath.join(skewedFolder, "meta.json"), skewedWrite, skewedWrite);
        births.set(skewedFolder, { birthMs: baseMs + 10_000, mtimeMs: baseMs + 20_300 });
      });
      wallMs = baseMs + 25_000;
      assertDetected(yield* service.detectRecording, { stopped: true });
    },
  );

  checkSerial(
    "invalidates finished-folder and mode-hints caches on mutation or symlink swap and fails closed",
    function* () {
      const { service, dir, writeFolder, replaceMeta } = yield* fixture({
        nowFsMs: settledFsNow,
      });
      const modesDir = NodePath.resolve(dir, "..", "modes");
      const modePath = NodePath.join(modesDir, "custom.json");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(modesDir, { recursive: true });
        await NodeFSP.writeFile(
          modePath,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "" }),
        );
      });
      yield* writeFolder("cached", {
        rawResult: "raw speech",
        result: "raw speech",
        modeName: "Custom",
        duration: 5_000,
        processingTime: 400,
      });

      using reads = vi.spyOn(MetaParser, "readRecordingFiles");
      using modeReads = vi.spyOn(RootResolver, "readSuperwhisperModeHintsWithStats");

      // Initial detectRecording caches both the finished folder and mode hints.
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);
      assert.equal(modeReads.mock.calls.length, 1);

      // Re-reading unchanged state hits both caches.
      reads.mockClear();
      modeReads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 0);
      assert.equal(modeReads.mock.calls.length, 0);

      // Changing modeProfile to "formatted" re-assesses the cached folder in memory without disk I/O.
      const formattedArm = yield* service.arm({
        target: draft("formatted-from-cache"),
        modeProfile: "formatted",
      });
      assert.include(formattedArm, { state: "bound", boundFolderId: "cached" });
      assert.equal(reads.mock.calls.length, 0);
      assert.equal(modeReads.mock.calls.length, 0);
      yield* service.cancel({ armId: formattedArm.armId });

      // Mutating mode JSON invalidates modeHintsCache so auto mode now expects an LLM result.
      yield* Effect.promise(async () => {
        const tmp = `${modePath}.tmp`;
        await NodeFSP.writeFile(
          tmp,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "claude-sonnet" }),
        );
        await NodeFSP.rename(tmp, modePath);
      });
      assert.isFalse(yield* detects(service)); // Consumed with rawResult after cancelled arm
      assert.equal(modeReads.mock.calls.length, 1);

      // Write a fresh finished recording and populate cache.
      yield* writeFolder("mutate-me", { rawResult: "done", modeName: "Voice" });
      const birth = yield* Effect.promise(() => folderTime(NodePath.join(dir, "cached")));
      const realStats = MetaParser.readPathStats;
      using _order = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
        const result = await realStats(path);
        if (path === NodePath.join(dir, "mutate-me") && result.kind === "ready") {
          result.stats.birthtimeMs = birth + 5_000;
          result.stats.mtimeMs = birth + 5_000;
        }
        return result;
      });

      reads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);

      // Unchanged re-check hits cache.
      reads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 0);

      // Mutating meta.json immediately invalidates cache and detects the in-progress recording.
      yield* replaceMeta("mutate-me", {
        rawResult: "formatting now",
        modeName: "Voice",
        languageModelName: "Synthetic model",
      });
      assertDetected(yield* service.detectRecording, { stopped: true });
      assert.equal(reads.mock.calls.length, 1);

      // Finish again, re-populate cache, then swap meta.json for a symlink -> must fail closed.
      yield* replaceMeta("mutate-me", { rawResult: "done again", modeName: "Voice" });
      assert.isFalse(yield* detects(service));
      reads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 0);

      const externalMeta = NodePath.join(dir, ".external-meta.json");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          externalMeta,
          JSON.stringify({
            rawResult: "secret symlink payload",
            modeName: "Custom",
            languageModelName: "Model",
          }),
        );
        await NodeFSP.rm(NodePath.join(dir, "mutate-me", "meta.json"));
        await NodeFSP.symlink(externalMeta, NodePath.join(dir, "mutate-me", "meta.json"));
      });
      assert.isFalse(yield* detects(service));
      assert.isAtLeast(reads.mock.calls.length, 1);

      // Swapping mode JSON for a symlink invalidates modeHintsCache and fails closed:
      // even though the symlink target tries to mark Voice as formatted, it is ignored.
      yield* replaceMeta("mutate-me", { rawResult: "done again", modeName: "Voice" });
      assert.isFalse(yield* detects(service));
      const externalMode = NodePath.join(dir, ".external-mode.json");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          externalMode,
          JSON.stringify({ name: "Voice", key: "voice", languageModelID: "hijacked" }),
        );
        await NodeFSP.rm(modePath);
        await NodeFSP.symlink(externalMode, modePath);
      });
      modeReads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(modeReads.mock.calls.length, 1);
    },
  );

  checkSerial(
    "skips re-hashing unchanged files in scanBound while bound and performs fresh reads during stabilization and mutations",
    function* () {
      const { service, writeFolder, replaceMeta, tick, deliveries } = yield* fixture({
        nowFsMs: settledFsNow,
      });
      yield* writeFolder("active", EARLY_META);
      const arm = yield* service.arm({ target: draft("fast-bound"), modeProfile: "auto" });
      assert.include(arm, {
        state: "bound",
        boundFolderId: "active",
      });

      using reads = vi.spyOn(MetaParser, "readRecordingFiles");

      // 8 unchanged 250 ms polls (2 s at 4 Hz) skip readRecordingFiles completely while bound.
      for (let i = 0; i < 8; i += 1) {
        yield* tick(250);
      }
      assert.equal(reads.mock.calls.length, 0);
      assert.equal((yield* service.listActiveArms)[0]?.state, "bound");

      // Finishing meta.json invalidates the bound snapshot, re-reads once, and enters stabilizing.
      const finalBytes = yield* replaceMeta("active", {
        rawResult: "stabilized speech",
        modeName: "Voice",
        duration: 5_000,
      });
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 1);
      assert.equal((yield* service.listActiveArms)[0]?.state, "stabilizing");

      // While stabilizing, every poll bypasses binding.lastSnapshot and performs a fresh read before deliver().
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 2);
      assert.deepEqual(deliveries(), []);
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 3);
      const [delivery] = yield* service.listPendingDeliveries;
      const expectedSha = NodeCrypto.createHash("sha256").update(finalBytes).digest("hex");
      const expectedDeliveryId = NodeCrypto.createHash("sha256")
        .update(`${arm.armId}:active:${expectedSha}`)
        .digest("hex")
        .slice(0, 24);
      assert.include(delivery, {
        armId: arm.armId,
        deliveryId: expectedDeliveryId,
        text: "stabilized speech",
      });
      yield* service.acknowledgeDelivery({ armId: arm.armId, deliveryId: expectedDeliveryId });

      // WAV growth or symlink swap during stabilizing resets stability and fails closed.
      const guard = yield* fixture({ nowFsMs: settledFsNow });
      yield* guard.writeFolder("guarded", EARLY_META);
      const second = yield* guard.service.arm({ target: draft("fast-guard"), modeProfile: "raw" });
      assert.include(second, { state: "bound", boundFolderId: "guarded" });
      yield* guard.replaceMeta("guarded", { rawResult: "initial" });
      yield* guard.tick();
      assert.equal((yield* guard.service.listActiveArms)[0]?.state, "stabilizing");

      reads.mockClear();
      yield* guard.tick(250);
      assert.equal(reads.mock.calls.length, 1);
      assert.deepEqual(yield* guard.service.listPendingDeliveries, []);

      // Appending to output.wav triggers a fresh read and resets stability.
      yield* guard.grow("guarded");
      yield* guard.tick(250);
      assert.equal(reads.mock.calls.length, 2);
      assert.deepEqual(yield* guard.service.listPendingDeliveries, []);

      // Replacing meta.json with a symlink breaks isFile(), falls through, and never delivers.
      const external = NodePath.join(guard.dir, ".symlink-meta.json");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(external, JSON.stringify({ rawResult: "private symlink" }));
        await NodeFSP.rm(NodePath.join(guard.dir, "guarded", "meta.json"));
        await NodeFSP.symlink(external, NodePath.join(guard.dir, "guarded", "meta.json"));
      });
      yield* guard.tick(250);
      yield* guard.tick(500);
      // Symlinked files are never cached, so both ticks fall through to fresh safe reads.
      assert.equal(reads.mock.calls.length, 4);
      assert.deepEqual(yield* guard.service.listPendingDeliveries, []);
      assert.notInclude(JSON.stringify(guard.events), "private symlink");
      assert.equal((yield* guard.service.listActiveArms)[0]?.armId, second.armId);
      assert.equal((yield* guard.service.listActiveArms)[0]?.state, "bound");
    },
  );

  checkSerial(
    "does not populate or hit caches for unsettled racy-clock or future stat tuples, including same-tick same-size rewrites",
    function* () {
      const maxStatMs = async (paths: ReadonlyArray<string>) => {
        const stats = await Promise.all(paths.map((path) => NodeFSP.lstat(path)));
        return Math.max(...stats.map((stat) => Math.max(stat.mtimeMs, stat.ctimeMs)));
      };

      let fsNowMs = 0;
      const { service, dir, writeFolder } = yield* fixture({
        nowFsMs: () => fsNowMs,
      });
      const modesDir = NodePath.resolve(dir, "..", "modes");
      const modePath = NodePath.join(modesDir, "custom.json");
      const folderPath = NodePath.join(dir, "racy-meta");
      const metaPath = NodePath.join(folderPath, "meta.json");
      const wavPath = NodePath.join(folderPath, "output.wav");
      const finishedMetaJson = '{"rawResult":"alpha","modeName":"Voice","languageModelName":"   "}';
      const activeMetaJson = '{"rawResult":"alpha","modeName":"Voice","languageModelName":"llm"}';
      assert.equal(finishedMetaJson.length, activeMetaJson.length);

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(modesDir, { recursive: true });
        await NodeFSP.writeFile(
          modePath,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "" }),
        );
      });
      yield* writeFolder("racy-meta");
      yield* Effect.promise(() => NodeFSP.writeFile(metaPath, finishedMetaJson));

      const modeLatestMs = yield* Effect.promise(() => maxStatMs([modesDir, modePath]));
      const folderLatestMs = yield* Effect.promise(() =>
        maxStatMs([folderPath, metaPath, wavPath]),
      );
      const minLatestMs = Math.min(modeLatestMs, folderLatestMs);

      using reads = vi.spyOn(MetaParser, "readRecordingFiles");
      using modeReads = vi.spyOn(RootResolver, "readSuperwhisperModeHintsWithStats");

      // Inside RACY_STAT_MARGIN_MS (2_000 ms), at the exact 2_000 ms boundary, and in the future:
      // neither finishedFolderCache nor modeHintsCache may populate or hit.
      for (const candidateNow of [minLatestMs + 1_000, minLatestMs + 2_000, minLatestMs - 5_000]) {
        fsNowMs = candidateNow;
        reads.mockClear();
        modeReads.mockClear();
        assert.isFalse(yield* detects(service));
        assert.isFalse(yield* detects(service));
        assert.equal(reads.mock.calls.length, 2);
        assert.equal(modeReads.mock.calls.length, 2);
      }

      // Same-tick same-size in-place meta.json rewrite is observed immediately when stats are racy.
      fsNowMs = minLatestMs + 1_000;
      yield* Effect.promise(async () => {
        const before = await NodeFSP.lstat(metaPath);
        const handle = await NodeFSP.open(metaPath, "r+");
        try {
          await handle.write(Buffer.from(activeMetaJson, "utf8"), 0, activeMetaJson.length, 0);
        } finally {
          await handle.close();
        }
        await NodeFSP.utimes(metaPath, before.atime, before.mtime);
      });
      assertDetected(yield* service.detectRecording, { stopped: true });

      // Once settled strictly past RACY_STAT_MARGIN_MS, caches populate and hit; rolling the
      // clock backwards invalidates cached entries instead of trusting future/racy stats.
      yield* Effect.promise(() => NodeFSP.writeFile(metaPath, finishedMetaJson));
      const settledBaseMs = yield* Effect.promise(() =>
        maxStatMs([modesDir, modePath, folderPath, metaPath, wavPath]),
      );
      fsNowMs = settledBaseMs + 5_000;
      reads.mockClear();
      modeReads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);
      assert.equal(modeReads.mock.calls.length, 1);

      fsNowMs = minLatestMs + 500;
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 2);
      assert.equal(modeReads.mock.calls.length, 2);

      // Same-tick same-size in-place RIFF header rewrite in scanBound: binding.lastSnapshot is not
      // populated while racy, so the rewritten WAV header is read on the next poll.
      let boundFsNowMs = 0;
      const boundFixture = yield* fixture({ nowFsMs: () => boundFsNowMs });
      const validWav = wav(10);
      const boundFolder = NodePath.join(boundFixture.dir, "racy-wav");
      const boundWavPath = NodePath.join(boundFolder, "output.wav");
      const boundMetaPath = NodePath.join(boundFolder, "meta.json");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(boundFolder);
        await NodeFSP.writeFile(boundWavPath, Buffer.alloc(validWav.length, 0));
        await NodeFSP.writeFile(boundMetaPath, JSON.stringify(EARLY_META));
      });
      const boundLatestMs = yield* Effect.promise(() =>
        maxStatMs([boundFolder, boundWavPath, boundMetaPath]),
      );
      boundFsNowMs = boundLatestMs + 500;

      reads.mockClear();
      const boundArm = yield* boundFixture.service.arm({
        target: draft("racy-wav"),
        modeProfile: "auto",
      });
      assert.include(boundArm, { state: "bound", boundFolderId: "racy-wav" });
      const initialRead = yield* Effect.promise(
        () => reads.mock.results.at(-1)?.value as ReturnType<typeof MetaParser.readRecordingFiles>,
      );
      assert.isNull(initialRead.audioMs);

      yield* Effect.promise(async () => {
        const before = await NodeFSP.lstat(boundWavPath);
        const handle = await NodeFSP.open(boundWavPath, "r+");
        try {
          await handle.write(validWav, 0, validWav.length, 0);
        } finally {
          await handle.close();
        }
        await NodeFSP.utimes(boundWavPath, before.atime, before.mtime);
      });
      reads.mockClear();
      yield* boundFixture.tick(250);
      assert.equal(reads.mock.calls.length, 1);
      const updatedRead = yield* Effect.promise(
        () => reads.mock.results.at(-1)?.value as ReturnType<typeof MetaParser.readRecordingFiles>,
      );
      assert.equal(updatedRead.audioMs, 10_000);
    },
  );

  checkSerial(
    "never caches active formatted recordings with llmResult null in finishedFolderCache",
    function* () {
      const { service, writeFinished, replaceMeta } = yield* fixture({
        nowFsMs: settledFsNow,
      });
      const awaitingLlmMeta = {
        rawResult: "draft transcript",
        result: "draft transcript",
        modeName: "Voice",
        languageModelKey: "claude-sonnet",
        languageModelName: "Claude",
        llmResult: null,
        duration: 5_000,
        processingTime: 400,
      };
      yield* writeFinished("awaiting-llm", awaitingLlmMeta, 5_000);

      using reads = vi.spyOn(MetaParser, "readRecordingFiles");

      // In raw mode assessRecording treats this as finished, but formatted && llmResult === null
      // must prevent inserting into finishedFolderCache.
      const firstRawArm = yield* service.arm({ target: draft("raw-1"), modeProfile: "raw" });
      assert.equal(firstRawArm.state, "armed");
      assert.equal(reads.mock.calls.length, 1);
      yield* service.cancel({ armId: firstRawArm.armId });

      reads.mockClear();
      const secondRawArm = yield* service.arm({ target: draft("raw-2"), modeProfile: "raw" });
      assert.equal(secondRawArm.state, "armed");
      assert.equal(reads.mock.calls.length, 1);
      yield* service.cancel({ armId: secondRawArm.armId });

      reads.mockClear();
      assertDetected(yield* service.detectRecording, { stopped: true });
      assert.equal(reads.mock.calls.length, 1);

      // Once llmResult arrives, the settled finished recording is eligible for finishedFolderCache.
      yield* replaceMeta("awaiting-llm", {
        ...awaitingLlmMeta,
        llmResult: "Polished transcript.",
      });
      reads.mockClear();
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);
      assert.isFalse(yield* detects(service));
      assert.equal(reads.mock.calls.length, 1);
    },
  );

  checkSerial(
    "performs fresh reads during stabilization in scanBound and scanRetry before deliver",
    function* () {
      const { service, dir, writeFolder, replaceMeta, tick, deliveries, acknowledge } =
        yield* fixture({
          nowFsMs: settledFsNow,
        });
      yield* writeFolder("stab-bound", EARLY_META);
      const arm = yield* service.arm({ target: draft("fresh-stab"), modeProfile: "auto" });
      assert.include(arm, { state: "bound", boundFolderId: "stab-bound" });

      using reads = vi.spyOn(MetaParser, "readRecordingFiles");
      for (let i = 0; i < 4; i += 1) {
        yield* tick(250);
      }
      assert.equal(reads.mock.calls.length, 0);

      const v1 = JSON.stringify({
        rawResult: "first version",
        modeName: "Voice",
        duration: 5_000,
      });
      const v2 = JSON.stringify({
        rawResult: "secondversion",
        modeName: "Voice",
        duration: 5_000,
      });
      assert.equal(v1.length, v2.length);
      yield* replaceMeta("stab-bound", JSON.parse(v1) as Record<string, unknown>);
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 1);
      assert.equal((yield* service.listActiveArms)[0]?.state, "stabilizing");

      // Poll while stabilizing must bypass lastSnapshot even though stats are settled.
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 2);
      assert.deepEqual(deliveries(), []);

      // In-place same-size rewrite during stabilization is caught by the fresh read and resets stability.
      const metaPath = NodePath.join(dir, "stab-bound", "meta.json");
      yield* Effect.promise(async () => {
        const before = await NodeFSP.lstat(metaPath);
        const handle = await NodeFSP.open(metaPath, "r+");
        try {
          await handle.write(Buffer.from(v2, "utf8"), 0, v2.length, 0);
        } finally {
          await handle.close();
        }
        await NodeFSP.utimes(metaPath, before.atime, before.mtime);
      });
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 3);
      assert.deepEqual(deliveries(), []);
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 4);
      assert.deepEqual(deliveries(), []);
      yield* tick(250);
      assert.equal(reads.mock.calls.length, 5);
      assert.deepEqual(deliveries(), [[arm.target, "secondversion"]]);
      yield* acknowledge;

      // scanRetry also bypasses retry.lastSnapshot while stabilizing before delivering the retry.
      const retryFx = yield* fixture({ ...ready, nowFsMs: settledFsNow });
      const retryArm = yield* retryFx.service.arm({ target: draft("fresh-retry") });
      yield* retryFx.speak("long-rec", 300, "rough first pass");
      yield* retryFx.settle;
      assert.deepEqual(retryFx.deliveries(), []);

      yield* retryFx.importAudio("retry-rec", 300, "full refined transcript");
      yield* retryFx.tick(250);
      assert.deepEqual(retryFx.deliveries(), []);

      reads.mockClear();
      yield* retryFx.tick(250);
      assert.deepEqual(retryFx.deliveries(), []);
      yield* retryFx.tick(250);
      assert.deepEqual(retryFx.deliveries(), [[retryArm.target, "full refined transcript"]]);
      const retryReads = reads.mock.calls.filter(([path]) => path.endsWith("retry-rec"));
      assert.equal(retryReads.length, 2);
    },
  );

  checkSerial(
    "does not poison modeHintsCache on transient read errors or mid-write SyntaxError and self-heals",
    function* () {
      // 1. Mid-write SyntaxError on a mode JSON file must not be cached and must self-heal.
      const syntaxFx = yield* fixture({ nowFsMs: settledFsNow });
      const syntaxModesDir = NodePath.resolve(syntaxFx.dir, "..", "modes");
      const syntaxModePath = NodePath.join(syntaxModesDir, "custom.json");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(syntaxModesDir, { recursive: true });
        await NodeFSP.writeFile(syntaxModePath, '{"name":"Custom"');
      });
      yield* syntaxFx.writeFolder("fmt-syntax", {
        rawResult: "raw words",
        result: "raw words",
        modeName: "Custom",
        duration: 5_000,
        processingTime: 400,
      });

      using modeReads = vi.spyOn(RootResolver, "readSuperwhisperModeHintsWithStats");
      assert.isFalse(yield* detects(syntaxFx.service));
      assert.equal(modeReads.mock.calls.length, 1);
      // Repeating without changing the file must still re-read instead of hitting a poisoned cache.
      assert.isFalse(yield* detects(syntaxFx.service));
      assert.equal(modeReads.mock.calls.length, 2);

      // Completing the write self-heals on the next detectRecording and populates a clean cache.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          syntaxModePath,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "claude-sonnet" }),
        ),
      );
      assertDetected(yield* syntaxFx.service.detectRecording, { stopped: true });
      assert.equal(modeReads.mock.calls.length, 3);
      const syntaxArm = yield* syntaxFx.service.arm({ target: draft("healed-syntax") });
      assert.include(syntaxArm, { state: "bound", boundFolderId: "fmt-syntax" });
      assert.equal(modeReads.mock.calls.length, 3);
      yield* syntaxFx.service.cancel({ armId: syntaxArm.armId });

      // 2. Transient readRegularFileSafe failure must not poison modeHintsCache and must self-heal
      //    on the next detectRecording/arm without any filesystem stat change.
      const transientFx = yield* fixture({ nowFsMs: settledFsNow });
      const transientModesDir = NodePath.resolve(transientFx.dir, "..", "modes");
      const transientModePath = NodePath.join(transientModesDir, "custom.json");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(transientModesDir, { recursive: true });
        await NodeFSP.writeFile(
          transientModePath,
          JSON.stringify({ name: "Custom", key: "custom", languageModelID: "claude-sonnet" }),
        );
      });
      yield* transientFx.writeFolder("fmt-transient", {
        rawResult: "raw words",
        result: "raw words",
        modeName: "Custom",
        duration: 5_000,
        processingTime: 400,
      });

      modeReads.mockClear();
      const realReadRegularFileSafe = MetaParser.readRegularFileSafe;
      let failOnce = true;
      using _transient = vi
        .spyOn(MetaParser, "readRegularFileSafe")
        .mockImplementation(async (filePath, maxBytes) => {
          if (failOnce && filePath === transientModePath) {
            failOnce = false;
            return { kind: "transient", confirmedFile: true };
          }
          return realReadRegularFileSafe(filePath, maxBytes);
        });

      assert.isFalse(yield* detects(transientFx.service));
      assert.equal(modeReads.mock.calls.length, 1);

      // Next detectRecording with identical file/dir stats self-heals and caches cleanly.
      assertDetected(yield* transientFx.service.detectRecording, { stopped: true });
      assert.equal(modeReads.mock.calls.length, 2);

      // Subsequent arm() hits the healed cache and binds the active formatted recording.
      const transientArm = yield* transientFx.service.arm({ target: draft("healed-transient") });
      assert.include(transientArm, { state: "bound", boundFolderId: "fmt-transient" });
      assert.equal(modeReads.mock.calls.length, 2);
    },
  );
});
