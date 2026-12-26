import type * as Electron from "electron";
import {
  JONES_RENDERER_PROFILE_GRACE_MS,
  JONES_RENDERER_PROFILE_VERSION,
  type JonesCpuProfile,
  JonesRendererProfileErrorCode,
  type JonesRendererProfileLongTasks,
  type JonesRendererProfileMainThread,
  type JonesRendererProfileRequest,
  type JonesRendererProfileResponse,
} from "@t3tools/contracts/jones/rendererProfile";
import { ownedDirectory } from "@t3tools/shared/jones/privateJournal";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";

const SAMPLING_INTERVAL_US = 1_000;
const KEPT_PROFILES = 10;
const PROFILE_FILE = /^main-window-.+\.cpuprofile$/;
const MAX_NAME_LENGTH = 200;
const LONG_TASK_REPLY_MS = 3_000;
/** An isolated world of its own: page code cannot see the observer, and it cannot see page globals. */
const LONG_TASK_WORLD_ID = 7_313;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const { logWarning } = makeComponentLogger("jones-renderer-profile");

class RendererProfileError extends Schema.TaggedError<RendererProfileError>()(
  "RendererProfileError",
  { code: JonesRendererProfileErrorCode, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return {
      "window-unavailable": "Jones Code has no open main window to profile.",
      busy: "Another recording of this window is running. Try again when it ends.",
      "debugger-in-use":
        "Developer Tools or another debugger is using the Jones Code window. Close it, then try again.",
      interrupted:
        "The recording stopped early because the window closed, crashed, or another debugger took over.",
      timeout: "The Jones Code window did not finish the recording in time.",
      failed: "Jones Code could not record or save the profile.",
    }[this.code];
  }
}

interface RecordedProfile {
  readonly path: string;
  readonly mainThread: JonesRendererProfileMainThread | null;
  readonly longTasks: JonesRendererProfileLongTasks | null;
}

export class RendererProfiler extends Context.Service<
  RendererProfiler,
  {
    /** Records the main window only. Interrupting it detaches the debugger and saves nothing. */
    readonly record: (input: {
      readonly durationMs: number;
    }) => Effect.Effect<RecordedProfile, RendererProfileError>;
  }
>()("@t3tools/desktop/jones/rendererProfile/RendererProfiler") {}

/** A script's address without anything a query, fragment or inline `data:` URL could carry. */
function scriptUrl(url: string): string {
  if (/^(data|blob):/i.test(url)) return url.slice(0, url.indexOf(":") + 1);
  return url.replace(/[?#].*$/s, "");
}

/** Copies only call frames and timings, so nothing else V8 reports can reach the file. */
function projectProfile(profile: JonesCpuProfile): JonesCpuProfile {
  return {
    nodes: profile.nodes.map(({ id, callFrame, hitCount, children }) => ({
      id,
      callFrame: {
        functionName: callFrame.functionName.slice(0, MAX_NAME_LENGTH),
        scriptId: callFrame.scriptId,
        url: scriptUrl(callFrame.url),
        lineNumber: callFrame.lineNumber,
        columnNumber: callFrame.columnNumber,
      },
      ...(hitCount === undefined ? {} : { hitCount }),
      ...(children === undefined ? {} : { children }),
    })),
    startTime: profile.startTime,
    endTime: profile.endTime,
    samples: profile.samples,
    timeDeltas: profile.timeDeltas,
  };
}

type Metrics = ReadonlyMap<string, number>;

function mainThreadTime(before: Metrics, after: Metrics): JonesRendererProfileMainThread | null {
  const elapsedMs = (name: string) =>
    Math.round(((after.get(name) ?? Number.NaN) - (before.get(name) ?? Number.NaN)) * 1_000);
  const times = {
    windowMs: elapsedMs("Timestamp"),
    taskMs: elapsedMs("TaskDuration"),
    scriptMs: elapsedMs("ScriptDuration"),
    layoutMs: elapsedMs("LayoutDuration"),
    styleMs: elapsedMs("RecalcStyleDuration"),
  };
  return Object.values(times).every(Number.isFinite) ? times : null;
}

/** Returns timings only. The observer disconnects itself, so an abandoned recording leaves nothing. */
const longTaskScript = (durationMs: number) => `new Promise((resolve) => {
  let count = 0, longestMs = 0, totalMs = 0;
  const add = (entries) => {
    for (const { duration } of entries) {
      count += 1;
      totalMs += duration;
      longestMs = Math.max(longestMs, duration);
    }
  };
  const observer = new PerformanceObserver((list) => add(list.getEntries()));
  observer.observe({ entryTypes: ["longtask"] });
  setTimeout(() => {
    add(observer.takeRecords());
    observer.disconnect();
    resolve([count, longestMs, totalMs]);
  }, ${durationMs});
})`;

const isLongTaskReply = Schema.is(Schema.Tuple([Schema.Int, Schema.Finite, Schema.Finite]));

const observeLongTasks = (webContents: Electron.WebContents, durationMs: number) =>
  Effect.tryPromise({
    try: (): Promise<unknown> =>
      webContents.executeJavaScriptInIsolatedWorld(LONG_TASK_WORLD_ID, [
        { code: longTaskScript(durationMs) },
      ]),
    catch: (cause) => new RendererProfileError({ code: "failed", cause }),
  }).pipe(
    Effect.map((reply) =>
      isLongTaskReply(reply)
        ? { count: reply[0], longestMs: Math.round(reply[1]), totalMs: Math.round(reply[2]) }
        : null,
    ),
    // The profile is still useful without this count.
    Effect.orElseSucceed(() => null),
  );

const captureFrom = Effect.fn("RendererProfiler.capture")(function* (
  webContents: Electron.WebContents,
  durationMs: number,
) {
  const send = (method: string, params?: Record<string, unknown>) =>
    Effect.tryPromise({
      try: (): Promise<unknown> => webContents.debugger.sendCommand(method, params),
      catch: (cause) => new RendererProfileError({ code: "failed", cause }),
    });
  const readMetrics = send("Performance.getMetrics").pipe(
    Effect.map((reply): Metrics => {
      const { metrics } = reply as {
        readonly metrics: ReadonlyArray<{ name: string; value: number }>;
      };
      return new Map(metrics.map(({ name, value }) => [name, value]));
    }),
  );

  yield* send("Performance.enable");
  yield* send("Profiler.enable");
  yield* send("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
  const longTasks = yield* observeLongTasks(webContents, durationMs).pipe(
    Effect.timeoutOption(Duration.millis(durationMs + LONG_TASK_REPLY_MS)),
    Effect.map(Option.getOrNull),
    Effect.forkChild,
  );
  yield* send("Profiler.start");
  const before = yield* readMetrics;
  yield* Effect.sleep(Duration.millis(durationMs));
  const after = yield* readMetrics;
  const { profile } = (yield* send("Profiler.stop")) as { readonly profile: JonesCpuProfile };
  return {
    profile,
    mainThread: mainThreadTime(before, after),
    longTasks: yield* Fiber.join(longTasks),
  };
});

/** Holds the window's debugger for one capture. Whatever ends the capture detaches it. */
const withDebugger = Effect.fn("RendererProfiler.withDebugger")(function* <A>(
  webContents: Electron.WebContents,
  use: Effect.Effect<A, RendererProfileError>,
) {
  const lost = yield* Deferred.make<never, RendererProfileError>();
  let attached = false;
  const onLost = () => {
    Deferred.doneUnsafe(lost, Effect.fail(new RendererProfileError({ code: "interrupted" })));
  };
  const onDetach = () => {
    // Another client may own the debugger from here on, so do not detach it.
    attached = false;
    onLost();
  };
  const acquire = Effect.try({
    try: () => {
      webContents.debugger.attach();
      attached = true;
      webContents.debugger.on("detach", onDetach);
      webContents.on("render-process-gone", onLost);
      webContents.on("destroyed", onLost);
    },
    catch: (cause) => new RendererProfileError({ code: "debugger-in-use", cause }),
  });
  const release = Effect.sync(() => {
    webContents.debugger.removeListener("detach", onDetach);
    webContents.removeListener("render-process-gone", onLost);
    webContents.removeListener("destroyed", onLost);
    if (!attached || webContents.isDestroyed()) return;
    try {
      webContents.debugger.detach();
    } catch {
      // The window can close between the check and the call; it takes the attachment with it.
    }
  });
  return yield* Effect.acquireUseRelease(
    acquire,
    () => Effect.raceFirst(use, Deferred.await(lost)),
    () => release,
  );
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let recording = false;

  const save = Effect.fn("RendererProfiler.save")(
    function* (profile: JonesCpuProfile) {
      const directory = path.join(environment.stateDir, "renderer-profiles");
      yield* Effect.tryPromise({
        try: () => ownedDirectory(directory),
        catch: (cause) => new RendererProfileError({ code: "failed", cause }),
      });
      const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
      const file = path.join(directory, `main-window-${stamp}.cpuprofile`);
      const contents = yield* encodeJson(projectProfile(profile));
      yield* fileSystem.writeFileString(file, contents, { flag: "wx", mode: 0o600 });
      const saved = (yield* fileSystem.readDirectory(directory))
        .filter((name) => PROFILE_FILE.test(name))
        .toSorted();
      yield* Effect.forEach(
        saved.slice(0, -KEPT_PROFILES),
        (name) => fileSystem.remove(path.join(directory, name)).pipe(Effect.ignore),
        { discard: true },
      );
      return file;
    },
    Effect.mapError((cause) => new RendererProfileError({ code: "failed", cause })),
  );

  const recordWindow = Effect.fn("RendererProfiler.recordWindow")(function* (durationMs: number) {
    const window = yield* electronWindow.main;
    if (Option.isNone(window) || window.value.webContents.isDestroyed()) {
      return yield* new RendererProfileError({ code: "window-unavailable" });
    }
    const { webContents } = window.value;
    // Chromium lets a second client attach beside Developer Tools, which would disturb it.
    if (webContents.isDevToolsOpened() || webContents.debugger.isAttached()) {
      return yield* new RendererProfileError({ code: "debugger-in-use" });
    }
    const captured = yield* withDebugger(webContents, captureFrom(webContents, durationMs)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(durationMs + JONES_RENDERER_PROFILE_GRACE_MS),
        orElse: () => Effect.fail(new RendererProfileError({ code: "timeout" })),
      }),
    );
    const { profile, ...timings } = captured;
    return { path: yield* save(profile), ...timings };
  });

  return RendererProfiler.of({
    record: Effect.fn("RendererProfiler.record")(function* ({ durationMs }) {
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (recording) return Effect.fail(new RendererProfileError({ code: "busy" }));
          recording = true;
          return Effect.void;
        }),
        () => recordWindow(durationMs),
        () =>
          Effect.sync(() => {
            recording = false;
          }),
      );
    }),
  });
});

export const layer = Layer.effect(RendererProfiler, make);

/** Answers one control-socket request. */
export const dispatchRendererProfile = Effect.fn("RendererProfiler.dispatch")(function* (
  profiler: RendererProfiler["Service"],
  appVersion: string,
  request: JonesRendererProfileRequest,
) {
  const envelope = {
    version: JONES_RENDERER_PROFILE_VERSION,
    requestId: request.requestId,
  } as const;
  return yield* profiler.record(request).pipe(
    Effect.map((recorded): JonesRendererProfileResponse => ({
      ...envelope,
      ok: true,
      appVersion,
      ...recorded,
    })),
    Effect.tapError((error) =>
      error.code === "failed"
        ? logWarning("failed to record a renderer profile", { cause: error })
        : Effect.void,
    ),
    Effect.catch((error) =>
      Effect.succeed<JonesRendererProfileResponse>({
        ...envelope,
        ok: false,
        code: error.code,
        message: error.message,
      }),
    ),
  );
});
