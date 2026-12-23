import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { LOCALITY_PROBE_RETRIES, retryLocalityProbe } from "./forwardLocality.ts";

// The desktop's port-forward locality probe dials an environment's tunnel route, so it must give up.
describe("port-forward locality probe retries", () => {
  class ProbeError {
    readonly _tag = "ProbeError";
    constructor(readonly cause: unknown) {}
  }

  // Electron flattens a main-process failure into the message the renderer's promise rejects with.
  const flattened = (tag: string) =>
    new Error(`Error invoking remote method 'desktop:port-forward-shares-loopback': ${tag}: text`);

  /** A probe that fails with `causes` in turn, then answers `true`. */
  const scriptedProbe = (causes: ReadonlyArray<unknown>) => {
    let calls = 0;
    const probe = Effect.suspend(() => {
      const cause = causes[calls++];
      return cause === undefined ? Effect.succeed(true) : Effect.fail(new ProbeError(cause));
    });
    return { probe, calls: () => calls };
  };

  effectIt.effect(
    "stops probing an environment that never answers after a bounded number of tries",
    () =>
      Effect.gen(function* () {
        const { probe, calls } = scriptedProbe(
          Array.from({ length: 1000 }, () => flattened("LoopbackTunnelUnavailableError")),
        );
        const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 hour");
        expect(calls()).toBe(1 + LOCALITY_PROBE_RETRIES);
        // Settled already: joining needs no more time to pass.
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
      }),
  );

  effectIt.effect("stops at once when the environment's tunnel route turns the probe away", () =>
    Effect.gen(function* () {
      const { probe, calls } = scriptedProbe([flattened("LoopbackTunnelRouteRejectedError")]);
      const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 hour");
      expect(calls()).toBe(1);
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    }),
  );

  effectIt.effect("rides out a brief reconnect race", () =>
    Effect.gen(function* () {
      const { probe, calls } = scriptedProbe([
        flattened("LoopbackTunnelUnavailableError"),
        new Error("connection reset"),
      ]);
      const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(fiber)).toBe(true);
      expect(calls()).toBe(3);
    }),
  );
});
