// oxlint-disable effecttsgo/node-builtin-import -- This adapter test binds the real control socket and checks saved file permissions.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { JonesRendererProfileResponse } from "@t3tools/contracts/jones/rendererProfile";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as DesktopAppActivation from "../../app/DesktopAppActivation.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { DesktopUpdates } from "../../updates/DesktopUpdatesService.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as RendererProfiler from "./RendererProfiler.ts";

const SECRET = "text from a thread";

const rawProfile = {
  nodes: [
    {
      id: 1,
      callFrame: {
        functionName: "burn",
        scriptId: "7",
        url: `t3code://app/assets/main.js?q=${SECRET}#${SECRET}`,
        lineNumber: 0,
        columnNumber: 10,
      },
      hitCount: 1,
      deoptReason: SECRET,
    },
    {
      id: 2,
      callFrame: {
        functionName: "inline",
        scriptId: "8",
        url: `data:text/javascript,${SECRET}`,
        lineNumber: 0,
        columnNumber: 0,
      },
    },
  ],
  startTime: 0,
  endTime: 1_000,
  samples: [1],
  timeDeltas: [0],
  extra: SECRET,
};

/** Electron's window and debugger, with the one-client rule and events that the recorder relies on. */
class FakeWebContents extends NodeEvents.EventEmitter {
  destroyed = false;
  devTools = false;
  attached = false;
  detachCalls = 0;
  readonly commands: string[] = [];
  #sampling = Promise.withResolvers<void>();
  /** Settles once the sampler runs and the recorder is about to wait. */
  readonly sampling = this.#sampling.promise;
  /** Replaces a command's reply. */
  reply: (method: string) => Promise<unknown> | undefined = () => undefined;
  #metricsReads = 0;
  readonly debugger = Object.assign(new NodeEvents.EventEmitter(), {
    isAttached: () => this.attached,
    attach: () => {
      if (this.attached) throw new Error("Another debugger is already attached to this target.");
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
      this.detachCalls += 1;
      this.debugger.emit("detach", {}, "target closed");
    },
    sendCommand: (method: string): Promise<unknown> => {
      this.commands.push(method);
      const custom = this.reply(method);
      if (custom) return custom;
      if (method === "Profiler.stop") return Promise.resolve({ profile: rawProfile });
      if (method !== "Performance.getMetrics") return Promise.resolve({});
      const read = this.#metricsReads++;
      this.#sampling.resolve();
      return Promise.resolve({
        metrics: [
          { name: "Timestamp", value: 100 + read * 2 },
          { name: "TaskDuration", value: 5 + read * 1.5 },
          { name: "ScriptDuration", value: 4 + read },
          { name: "LayoutDuration", value: 1 + read * 0.25 },
          { name: "RecalcStyleDuration", value: 1 + read * 0.125 },
        ],
      });
    },
  });
  isDestroyed = () => this.destroyed;
  isDevToolsOpened = () => this.devTools;
  executeJavaScriptInIsolatedWorld = (): Promise<unknown> => Promise.resolve([3, 120.4, 260.2]);
}

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-profile-test-"))),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
);

const windowLayer = (
  main: Effect.Effect<Option.Option<{ readonly webContents: FakeWebContents }>>,
) =>
  Layer.succeed(ElectronWindow.ElectronWindow, {
    main,
  } as unknown as ElectronWindow.ElectronWindow["Service"]);

const setup = Effect.fn(function* (options: { readonly window?: boolean } = {}) {
  const root = yield* temporaryDirectory;
  const webContents = new FakeWebContents();
  const profiler = yield* RendererProfiler.RendererProfiler.pipe(
    Effect.provide(
      RendererProfiler.layer.pipe(
        Layer.provide(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            stateDir: root,
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provide(
          windowLayer(
            options.window === false ? Effect.succeedNone : Effect.succeedSome({ webContents }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  const directory = NodePath.join(root, "renderer-profiles");
  /** Starts a recording and returns once the sampler runs. */
  const start = Effect.fn(function* (durationMs = 2_000) {
    const fiber = yield* Effect.forkChild(Effect.flip(profiler.record({ durationMs })));
    yield* Effect.promise(() => webContents.sampling);
    return fiber;
  });
  const saved = Effect.promise(() => NodeFSP.readdir(directory).catch(() => [] as string[]));
  return { webContents, profiler, directory, start, saved };
});

const expectReleased = (webContents: FakeWebContents) => {
  expect(webContents.attached).toBe(false);
  expect(webContents.debugger.listenerCount("detach")).toBe(0);
  expect(webContents.listenerCount("destroyed")).toBe(0);
  expect(webContents.listenerCount("render-process-gone")).toBe(0);
};

describe("renderer profiler", () => {
  it.effect("saves an owner-only profile without page data and releases the debugger", () =>
    Effect.gen(function* () {
      const { webContents, profiler, directory } = yield* setup();
      const fiber = yield* Effect.forkChild(profiler.record({ durationMs: 2_000 }));
      yield* Effect.promise(() => webContents.sampling);
      yield* TestClock.adjust("2 seconds");
      const recorded = yield* Fiber.join(fiber);

      expect(recorded.mainThread).toEqual({
        windowMs: 2_000,
        taskMs: 1_500,
        scriptMs: 1_000,
        layoutMs: 250,
        styleMs: 125,
      });
      expect(recorded.longTasks).toEqual({ count: 3, longestMs: 120, totalMs: 260 });
      expectReleased(webContents);

      const [folder, file, text] = yield* Effect.promise(() =>
        Promise.all([
          NodeFSP.stat(directory),
          NodeFSP.stat(recorded.path),
          NodeFSP.readFile(recorded.path, "utf8"),
        ]),
      );
      expect(folder.mode & 0o777).toBe(0o700);
      expect(file.mode & 0o777).toBe(0o600);
      expect(text).toContain("burn");
      expect(text).toContain("t3code://app/assets/main.js");
      expect(text).not.toContain(SECRET);
    }).pipe(Effect.scoped),
  );

  it.effect("records one profile at a time", () =>
    Effect.gen(function* () {
      const { webContents, profiler, start } = yield* setup();
      const first = yield* start();
      expect(yield* Effect.flip(profiler.record({ durationMs: 1_000 }))).toMatchObject({
        code: "busy",
      });
      expect(webContents.attached).toBe(true);
      yield* Fiber.interrupt(first);
      expectReleased(webContents);

      const again = yield* Effect.forkChild(profiler.record({ durationMs: 1_000 }));
      yield* TestClock.adjust("1 second");
      assert.isString((yield* Fiber.join(again)).path);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves Developer Tools and other debuggers alone", () =>
    Effect.gen(function* () {
      const { webContents, profiler } = yield* setup();
      webContents.devTools = true;
      expect(yield* Effect.flip(profiler.record({ durationMs: 1_000 }))).toMatchObject({
        code: "debugger-in-use",
      });
      webContents.devTools = false;
      webContents.attached = true;
      expect(yield* Effect.flip(profiler.record({ durationMs: 1_000 }))).toMatchObject({
        code: "debugger-in-use",
      });
      expect(webContents).toMatchObject({ attached: true, detachCalls: 0, commands: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("reports a missing window", () =>
    Effect.gen(function* () {
      const { profiler } = yield* setup({ window: false });
      expect(yield* Effect.flip(profiler.record({ durationMs: 1_000 }))).toMatchObject({
        code: "window-unavailable",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("detaches when a command fails, before or after the wait", () =>
    Effect.gen(function* () {
      for (const failing of ["Profiler.start", "Profiler.stop"]) {
        const { webContents, profiler, saved } = yield* setup();
        webContents.reply = (method) =>
          method === failing ? Promise.reject(new Error("Target closed.")) : undefined;
        const fiber = yield* Effect.forkChild(Effect.flip(profiler.record({ durationMs: 1_000 })));
        if (failing === "Profiler.stop") {
          yield* Effect.promise(() => webContents.sampling);
        }
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(fiber)).toMatchObject({ code: "failed" });
        expectReleased(webContents);
        expect(yield* saved).toEqual([]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("detaches when the window never answers", () =>
    Effect.gen(function* () {
      const { webContents, start, saved } = yield* setup();
      webContents.reply = (method) =>
        method === "Profiler.stop" ? new Promise(() => undefined) : undefined;
      const fiber = yield* start(1_000);
      yield* TestClock.adjust("16 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: "timeout" });
      expectReleased(webContents);
      expect(yield* saved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops when the window closes, its page crashes, or another debugger takes over", () =>
    Effect.gen(function* () {
      const closed = yield* setup();
      const closing = yield* closed.start();
      closed.webContents.destroyed = true;
      closed.webContents.emit("destroyed");
      expect(yield* Fiber.join(closing)).toMatchObject({ code: "interrupted" });
      // A closed window took its debugger with it; calling into it would throw.
      expect(closed.webContents.detachCalls).toBe(0);
      expect(yield* closed.saved).toEqual([]);

      const crashed = yield* setup();
      const crashing = yield* crashed.start();
      crashed.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      expect(yield* Fiber.join(crashing)).toMatchObject({ code: "interrupted" });
      expectReleased(crashed.webContents);

      const taken = yield* setup();
      const losing = yield* taken.start();
      taken.webContents.debugger.emit("detach", {}, "replaced_with_devtools");
      expect(yield* Fiber.join(losing)).toMatchObject({ code: "interrupted" });
      expect(taken.webContents.detachCalls).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the ten newest profiles and leaves other files", () =>
    Effect.gen(function* () {
      const { profiler, directory, saved } = yield* setup();
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(directory, { mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(directory, "notes.txt"), "");
        for (let index = 10; index < 22; index += 1) {
          await NodeFSP.writeFile(
            NodePath.join(directory, `main-window-1960-01-${index}.cpuprofile`),
            "",
          );
        }
      });
      const fiber = yield* Effect.forkChild(profiler.record({ durationMs: 1_000 }));
      yield* TestClock.adjust("1 second");
      const { path } = yield* Fiber.join(fiber);
      const names = yield* saved;
      expect(names).toHaveLength(11);
      expect(names).toContain("notes.txt");
      expect(names).toContain(NodePath.basename(path));
      expect(names).not.toContain("main-window-1960-01-12.cpuprofile");
    }).pipe(Effect.scoped),
  );
});

describe("renderer profile requests on the control socket", () => {
  /** Starts the desktop app's real control socket and returns a way to connect to it. */
  const startApp = Effect.fn(function* () {
    const platform = yield* HostProcess.Platform;
    const userId = yield* HostProcess.UserId;
    const stateDir = yield* temporaryDirectory;
    const webContents = new FakeWebContents();
    const services = yield* Layer.build(
      DesktopAppActivation.layer.pipe(
        Layer.provide(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            stateDir,
            platform,
            appVersion: "1.2.3",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provide(windowLayer(Effect.succeedSome({ webContents }))),
        Layer.provide(
          Layer.succeed(
            DesktopWindow.DesktopWindow,
            {} as unknown as DesktopWindow.DesktopWindow["Service"],
          ),
        ),
        Layer.provide(Layer.succeed(DesktopUpdates, {} as unknown as DesktopUpdates["Service"])),
        Layer.provide(NodeServices.layer),
      ),
    );
    yield* Context.get(services, DesktopAppActivation.DesktopAppActivation).start;
    const { address } = resolveDesktopAppControlAddress({
      stateDir,
      platform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: NodePath.join,
    });
    const connect = () => {
      const socket = NodeNet.createConnection(address);
      socket.setEncoding("utf8");
      const reply = new Promise<string>((resolve) => {
        let text = "";
        socket.on("data", (chunk) => (text += chunk));
        socket.on("close", () => resolve(text));
      });
      return {
        send: (message: unknown) => socket.write(`${JSON.stringify(message)}\n`),
        socket,
        reply,
      };
    };
    return { webContents, connect, profiles: NodePath.join(stateDir, "renderer-profiles") };
  });
  const request = (durationMs: number, version = 1) => ({
    version,
    requestId: "request-1",
    type: "jones-renderer-profile",
    durationMs,
  });

  it.live("detaches when the command disconnects", () =>
    Effect.gen(function* () {
      const { webContents, connect, profiles } = yield* startApp();
      const client = connect();
      const detached = new Promise<void>((resolve) =>
        webContents.debugger.once("detach", () => resolve()),
      );
      client.send(request(60_000));
      yield* Effect.promise(() => webContents.sampling);
      client.socket.destroy();
      yield* Effect.promise(() => detached);
      expect(webContents.attached).toBe(false);
      yield* Effect.promise(() => expect(NodeFSP.stat(profiles)).rejects.toThrow("ENOENT"));
    }).pipe(Effect.scoped),
  );

  it.live("answers with the refusal's code and message", () =>
    Effect.gen(function* () {
      const { webContents, connect } = yield* startApp();
      webContents.devTools = true;
      const client = connect();
      client.send(request(1_000));
      const response = JSON.parse(
        yield* Effect.promise(() => client.reply),
      ) as JonesRendererProfileResponse;
      expect(response).toMatchObject({
        ok: false,
        requestId: "request-1",
        code: "debugger-in-use",
      });
    }).pipe(Effect.scoped),
  );

  it.live("rejects durations over a minute and unknown versions without attaching", () =>
    Effect.gen(function* () {
      const { webContents, connect } = yield* startApp();
      for (const rejected of [request(60_001), request(0), request(1_000, 2)]) {
        const client = connect();
        client.send(rejected);
        expect(JSON.parse(yield* Effect.promise(() => client.reply))).toMatchObject({
          ok: false,
          code: "invalid-request",
        });
      }
      expect(webContents.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
