import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { ServiceLauncherClientError } from "../../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../../config.ts";
import { publishServiceLauncher, serviceLauncherDir } from "../../serviceLauncher.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import { make, UpdateAdmissionFence } from "./UpdateAdmissionFence.ts";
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

it.effect("waits for a repository being cloned, however long that takes", () =>
  Effect.gen(function* () {
    const fence = yield* make;
    yield* fence.attach;
    let restarts = 0;
    const attempt = launcherHandoffAttempt({
      fence,
      quiet: Effect.succeed(true),
      request: Effect.sync(() => {
        restarts++;
        return "accepted" as const;
      }),
      reopened: Effect.void,
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const parent = yield* fileSystem.makeTempDirectoryScoped();
    const cloning = yield* Deferred.make<void>();
    const cloned = yield* Deferred.make<void>();
    const layerGit = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
      Layer.provideMerge(VcsProcess.layer),
      Layer.provide(VcsProjectConfig.layer),
    );
    const layerRepositories = SourceControlRepositoryService.layer.pipe(
      Layer.provide(Layer.succeed(UpdateAdmissionFence, fence)),
      Layer.provide(
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          SourceControlProviderRegistry.makeWithProviders([]),
        ),
      ),
      Layer.provideMerge(layerGit),
      Layer.provide(TestSourceControlHost.layer()),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(ServerConfig.layerTest(process.cwd(), parent)),
    );
    yield* Effect.gen(function* () {
      const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const run = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "launcher-handoff-test", cwd: parent, args });
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
      yield* run("init", "source");
      yield* run("-C", "source", ...identity, "commit", "--allow-empty", "-m", "initial");
      const clone = (name: string) =>
        repositories.cloneRepository(
          { remoteUrl: `file://${parent}/source`, destinationPath: `${parent}/${name}` },
          {
            timeoutMs: null,
            onProgress: () =>
              Deferred.succeed(cloning, undefined).pipe(Effect.andThen(Deferred.await(cloned))),
          },
        );
      const running = yield* clone("large").pipe(Effect.forkChild);
      yield* Deferred.await(cloning);
      expect(yield* fence.activeCloneCount).toBe(1);
      expect(yield* attempt).toBe(true);
      expect(restarts).toBe(0);

      yield* Deferred.succeed(cloned, undefined);
      yield* Fiber.join(running);
      expect(yield* fence.activeCloneCount).toBe(0);
      expect(yield* attempt).toBe(false);
      expect(restarts).toBe(1);

      const refused = yield* clone("late").pipe(Effect.flip);
      expect(refused.detail).toContain("restarting to install an update");
    }).pipe(Effect.provide(layerRepositories));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
