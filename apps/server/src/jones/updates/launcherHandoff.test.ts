import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { ServiceLauncherClientError } from "../../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../../config.ts";
import { publishServiceLauncher, serviceLauncherDir } from "../../serviceLauncher.ts";
import { make } from "./UpdateAdmissionFence.ts";
import { launcherHandoffAttempt, startLauncherHandoff } from "./launcherHandoff.ts";

it.effect("defers busy work without sending IPC and reopens the same admission fence", () =>
  Effect.gen(function* () {
    const fence = yield* make;
    yield* fence.attach;
    let calls = 0;
    expect(
      yield* launcherHandoffAttempt({
        fence,
        quiet: Effect.succeed(false),
        request: Effect.sync(() => {
          calls++;
          return "accepted" as const;
        }),
        reopened: Effect.void,
      }),
    ).toBe(true);
    expect(calls).toBe(0);
    const ticket = yield* fence.raise("manual");
    yield* ticket.release;
  }).pipe(Effect.scoped),
);

it.effect("keeps accepted and unknown handoffs fenced, but releases a definitive deferral", () =>
  Effect.gen(function* () {
    for (const outcome of ["accepted", "deferred", "unavailable", "unknown"] as const) {
      const fence = yield* make;
      yield* fence.attach;
      const request =
        outcome === "unknown"
          ? Effect.fail(new ServiceLauncherClientError({ operation: "timeout" }))
          : Effect.succeed(outcome);
      const again = yield* launcherHandoffAttempt({
        fence,
        quiet: Effect.succeed(true),
        request,
        reopened: Effect.void,
      });
      expect(again).toBe(outcome === "deferred");
      if (outcome === "accepted" || outcome === "unknown") {
        const refusal = yield* fence.raise("manual").pipe(Effect.flip);
        expect(refusal._tag).toBe("UpdateAdmissionBusy");
      } else {
        const ticket = yield* fence.raise("manual");
        yield* ticket.release;
      }
    }
  }).pipe(Effect.scoped),
);

it.effect("releases admission when native work stalls before launcher contact", () =>
  Effect.gen(function* () {
    const fence = yield* make;
    yield* fence.attach;
    const nativeScope = yield* Scope.make();
    const existing = yield* fence.nativeUse.pipe(Effect.provideService(Scope.Scope, nativeScope));
    let calls = 0;
    let reopens = 0;
    const attempt = launcherHandoffAttempt({
      fence,
      quiet: Effect.succeed(true),
      request: Effect.sync(() => {
        calls++;
        return "accepted" as const;
      }),
      reopened: Effect.sync(() => void reopens++),
    });
    const waiting = yield* Effect.forkChild(attempt);
    yield* existing.invalidated;
    yield* TestClock.adjust("1 second");
    const start = [{ request: { type: "provider-turn.start" } }];
    expect((yield* fence.admit(start).pipe(Effect.flip)).phase).toBe("handing-off");
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(waiting)).toBe(true);
    expect(calls).toBe(0);
    expect(reopens).toBe(1);
    yield* fence.admit(start);
    expect((yield* existing.checkCurrent.pipe(Effect.flip)).phase).toBe("installing");
    yield* Scope.close(nativeScope, Exit.void);
    expect(yield* attempt).toBe(false);
    expect(calls).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("does not request a handoff through an unattached or already occupied fence", () =>
  Effect.gen(function* () {
    const fence = yield* make;
    let calls = 0;
    const attempt = launcherHandoffAttempt({
      fence,
      quiet: Effect.succeed(true),
      request: Effect.sync(() => {
        calls++;
        return "accepted" as const;
      }),
      reopened: Effect.void,
    });
    expect(yield* attempt).toBe(true);
    yield* fence.attach;
    const occupied = yield* fence.raise("manual");
    expect(yield* attempt).toBe(true);
    expect(calls).toBe(0);
    yield* occupied.release;
  }).pipe(Effect.scoped),
);

// The 0.1.17 launcher copies `t3` without its app and keeps running after a fixed server starts.
it.effect.each([
  ["before the launcher publishes its copy", false],
  ["after the launcher published its copy", true],
] as const)("a started Mac server gives an older launcher's copy its app %s", ([, published]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-launcher-copy-" });
    const version = "0.1.18-preview.20261226.100.1";
    const runtime = path.join(baseDir, "runtime", "versions", version);
    const app = path.join(runtime, "Jones Code.app");
    yield* fs.makeDirectory(runtime, { recursive: true });
    yield* fs.writeFileString(path.join(runtime, "t3"), "#!/bin/sh\n");
    const copyFolder = serviceLauncherDir(baseDir);
    const olderLauncherPublishes = Effect.promise(() =>
      publishServiceLauncher(copyFolder, path.join(runtime, "t3"), version),
    );
    if (published) yield* olderLauncherPublishes;
    yield* fs.makeDirectory(app);
    const start = (managed: boolean) =>
      startLauncherHandoff({ managed, currentVersion: version }).pipe(
        Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
      );

    yield* start(false);
    expect(yield* fs.exists(path.join(copyFolder, "Jones Code.app"))).toBe(false);
    yield* start(true);
    expect(yield* fs.realPath(path.join(copyFolder, "Jones Code.app"))).toBe(
      yield* fs.realPath(app),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
