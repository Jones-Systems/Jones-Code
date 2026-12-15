import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import {
  AppNapBlocker,
  holdBackendAppNapGuard,
  type PowerSaveBlockerPort,
} from "./backendAppNapGuard.ts";

const makeBlocker = (overrides: Partial<PowerSaveBlockerPort> = {}) => {
  const events: Array<string> = [];
  const started = new Set<number>();
  const blocker: PowerSaveBlockerPort = {
    start: (type) => {
      events.push(`start:${type}`);
      started.add(7);
      return 7;
    },
    stop: (id) => {
      events.push(`stop:${id}`);
      started.delete(id);
    },
    isStarted: (id) => started.has(id),
    ...overrides,
  };
  return { blocker, events };
};

const hold = (platform: NodeJS.Platform, blocker: PowerSaveBlockerPort | undefined) =>
  holdBackendAppNapGuard.pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(AppNapBlocker, blocker),
  );

describe("holdBackendAppNapGuard", () => {
  it.effect("prevents app suspension on macOS for as long as its scope is open", () =>
    Effect.gen(function* () {
      const { blocker, events } = makeBlocker();
      const scope = yield* Scope.make();
      yield* hold("darwin", blocker).pipe(Scope.provide(scope));
      assert.deepEqual(events, ["start:prevent-app-suspension"]);

      yield* Scope.close(scope, Exit.void);
      assert.deepEqual(events, ["start:prevent-app-suspension", "stop:7"]);
    }),
  );

  it.effect("releases the hold when the backend run's scope closes, however it ends", () =>
    Effect.gen(function* () {
      const { blocker, events } = makeBlocker();
      yield* Effect.scoped(
        hold("darwin", blocker).pipe(Effect.andThen(Effect.fail("backend crashed"))),
      ).pipe(Effect.ignore);
      assert.deepEqual(events, ["start:prevent-app-suspension", "stop:7"]);
    }),
  );

  it.effect("does not stop a blocker that is no longer started", () =>
    Effect.gen(function* () {
      const { blocker, events } = makeBlocker({ isStarted: () => false });
      yield* Effect.scoped(hold("darwin", blocker));
      assert.deepEqual(events, ["start:prevent-app-suspension"]);
    }),
  );

  it.effect.each(["linux", "win32"] as const)("holds nothing on %s", (platform) =>
    Effect.gen(function* () {
      const { blocker, events } = makeBlocker();
      yield* Effect.scoped(hold(platform, blocker));
      assert.deepEqual(events, []);
    }),
  );

  it.effect("holds nothing outside an Electron main process", () =>
    Effect.scoped(hold("darwin", undefined)),
  );

  it.effect("lets the backend start when the blocker cannot", () =>
    Effect.gen(function* () {
      const { blocker } = makeBlocker({
        start: () => {
          throw new Error("powerSaveBlocker is unavailable");
        },
      });
      // The guard absorbs the failure: it logs and returns instead of failing the backend run.
      yield* Effect.scoped(hold("darwin", blocker));
    }),
  );
});
