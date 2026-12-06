import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Electron from "electron";

/** The slice of Electron's `powerSaveBlocker` the guard uses. */
export interface PowerSaveBlockerPort {
  readonly start: (type: "prevent-app-suspension") => number;
  readonly stop: (id: number) => void;
  readonly isStarted: (id: number) => boolean;
}

/**
 * Electron's blocker, or none outside an Electron main process (plain Node, where the
 * `electron` package exports only its binary path). Provide a fake to test the guard.
 */
export class AppNapBlocker extends Context.Reference<PowerSaveBlockerPort | undefined>(
  "t3/desktop/jones/AppNapBlocker",
  {
    defaultValue: () =>
      typeof Electron.powerSaveBlocker?.start === "function"
        ? Electron.powerSaveBlocker
        : undefined,
  },
) {}

/**
 * Keeps macOS App Nap from stretching the backend scheduler's 5-second timer while the local
 * backend runs. `prevent-app-suspension` holds neither the display nor the system awake, so
 * the lid and system sleep still work. Other platforms hold nothing, and a blocker that
 * cannot start never stops the backend from starting.
 */
export const holdBackendAppNapGuard: Effect.Effect<void, never, Scope.Scope> = Effect.gen(
  function* () {
    const platform = yield* HostProcess.Platform;
    const blocker = yield* AppNapBlocker;
    if (platform !== "darwin" || blocker === undefined) return;
    const id = yield* Effect.acquireRelease(
      Effect.sync(() => blocker.start("prevent-app-suspension")),
      (held) =>
        Effect.sync(() => {
          if (blocker.isStarted(held)) blocker.stop(held);
        }),
    );
    yield* Effect.logDebug("Holding the macOS App Nap guard while the backend runs", { id });
  },
).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not hold the macOS App Nap guard; the backend runs without it", {
      cause,
    }),
  ),
);
