import { DESKTOP_JARVIS_STATUS_CHANNELS, type JarvisStatusSnapshot } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  OFFLINE_JARVIS_STATUS,
  UNSUPPORTED_JARVIS_STATUS,
  probeJarvisControlSocket,
  resolveJarvisSocketPath,
} from "./jarvisSocketClient.ts";

export class DesktopJarvisStatusService extends Context.Service<
  DesktopJarvisStatusService,
  {
    readonly getStatus: Effect.Effect<JarvisStatusSnapshot>;
    readonly pollNow: Effect.Effect<JarvisStatusSnapshot>;
  }
>()("@t3tools/desktop/jones/jarvis/DesktopJarvisStatusService") {}

export interface DesktopJarvisStatusServiceOptions {
  readonly platform: string;
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connectedPollIntervalMs?: number;
  readonly offlinePollIntervalMs?: number;
  readonly probe?: () => Promise<JarvisStatusSnapshot>;
  readonly onBroadcast?: (status: JarvisStatusSnapshot) => void;
}

function sameStatus(a: JarvisStatusSnapshot, b: JarvisStatusSnapshot): boolean {
  return a.availability === b.availability && a.captureState === b.captureState;
}

export const makeDesktopJarvisStatusService = Effect.fn("DesktopJarvisStatusService.make")(
  function* (options: DesktopJarvisStatusServiceOptions) {
    const supported = options.platform !== "win32";
    const connectedPollIntervalMs = options.connectedPollIntervalMs ?? 250;
    const offlinePollIntervalMs = options.offlinePollIntervalMs ?? 1_500;

    if (!supported) {
      return DesktopJarvisStatusService.of({
        getStatus: Effect.succeed(UNSUPPORTED_JARVIS_STATUS),
        pollNow: Effect.succeed(UNSUPPORTED_JARVIS_STATUS),
      });
    }

    const windows = yield* Effect.serviceOption(ElectronWindow.ElectronWindow);
    const services = yield* Effect.context<never>();
    const runSync = Effect.runSyncWith(services);
    const runProbe =
      options.probe ??
      (async () => {
        const socketPath = await resolveJarvisSocketPath({
          homeDir: options.homeDir,
          ...(options.env !== undefined ? { env: options.env } : {}),
        });
        return probeJarvisControlSocket({ socketPath });
      });

    let current: JarvisStatusSnapshot = OFFLINE_JARVIS_STATUS;
    let hasProbed = false;
    let inFlight: Promise<JarvisStatusSnapshot> | null = null;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const broadcast = (next: JarvisStatusSnapshot) => {
      if (options.onBroadcast !== undefined) {
        options.onBroadcast(next);
        return;
      }
      if (Option.isNone(windows)) return;
      const main = runSync(windows.value.main);
      if (Option.isNone(main)) return;
      const browserWindow = main.value;
      if (
        browserWindow.isDestroyed() ||
        browserWindow.webContents.isDestroyed() ||
        browserWindow.webContents.isLoadingMainFrame()
      ) {
        return;
      }
      browserWindow.webContents.send(DESKTOP_JARVIS_STATUS_CHANNELS.statusChanged, next);
    };

    const scheduleNext = () => {
      if (closed) return;
      const delayMs =
        current.availability === "connected" ? connectedPollIntervalMs : offlinePollIntervalMs;
      if (delayMs <= 0) return;
      if (timer !== undefined) clearTimeout(timer);
      // oxlint-disable-next-line effecttsgo/global-timers -- Unref'd timer polls local Jarvis state without keeping Electron alive.
      timer = setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, delayMs);
      timer.unref();
    };

    const pollOnce = (): Promise<JarvisStatusSnapshot> => {
      if (closed) return Promise.resolve(current);
      if (inFlight !== null) return inFlight;
      inFlight = (async () => {
        let next: JarvisStatusSnapshot;
        try {
          next = await runProbe();
        } catch {
          next = OFFLINE_JARVIS_STATUS;
        }
        hasProbed = true;
        const changed = !sameStatus(current, next);
        current = next;
        if (changed && !closed) {
          broadcast(next);
        }
        return next;
      })().finally(() => {
        inFlight = null;
        scheduleNext();
      });
      return inFlight;
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      }),
    );

    scheduleNext();

    return DesktopJarvisStatusService.of({
      getStatus: Effect.promise(async () => (hasProbed ? current : pollOnce())),
      pollNow: Effect.promise(() => pollOnce()),
    });
  },
);

export const layer = Layer.effect(
  DesktopJarvisStatusService,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return yield* makeDesktopJarvisStatusService({
      platform: environment.platform,
      homeDir: environment.homeDirectory,
      env: process.env,
    });
  }),
);
