import { it } from "@effect/vitest";
import type { OpenCodeClient } from "@opencode/client/effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "../OpenCodeServerOwner.ts";
import { OpenCode2Client } from "../v2/OpenCode2Client.ts";
import * as OpenCode2Server from "../v2/OpenCode2Server.ts";
import { openCodeRetirementKeys } from "./retirementKeys.ts";

const directory = "/work/opencode-fence";
const keysFor = (instanceId: string, environment: NodeJS.ProcessEnv) =>
  openCodeRetirementKeys({ instanceId, directory, environment }).pipe(Effect.provide(Path.layer));

const unused = () => Effect.die("Unexpected runtime call");

// Records each start under `label`. Every process exits once its scope's cleanup stops it, except
// the first one when `heldExit` is given: that one exits only when the test resolves it.
const makeRuntime = (label: string, starts: Array<string>, heldExit?: Deferred.Deferred<number>) =>
  ({
    startOpenCodeServerProcess: ({ verify }) =>
      Effect.gen(function* () {
        starts.push(label);
        const index = starts.filter((start) => start === label).length;
        const url = `http://127.0.0.1:${label === "v2" ? 5000 : 4000}${index}`;
        const version = verify === undefined ? "1.14.19" : yield* verify(url);
        const exited = yield* Deferred.make<number>();
        yield* Effect.addFinalizer(() => Deferred.succeed(exited, 0));
        return {
          url,
          version,
          isRunning: Effect.succeed(true),
          exitCode:
            heldExit !== undefined && index === 1
              ? Deferred.await(heldExit)
              : Deferred.await(exited),
        };
      }),
    connectToOpenCodeServer: unused,
    runOpenCodeCommand: unused,
    createOpenCodeSdkClient: () => ({}) as never,
    loadOpenCodeInventory: unused,
    loadOpenCodeSkills: unused,
  }) satisfies OpenCodeRuntime.OpenCodeRuntime["Service"];

// An OpenCode 2 API that answers only the readiness check.
const openCode2Api = {
  client: {
    server: { info: () => Effect.succeed({ version: "2.0.28" }) },
  } as unknown as OpenCodeClient,
  events: Effect.succeed(Stream.never),
  usageLimits: () => Effect.undefined,
  imageJobs: () => Effect.succeed([]),
  readImage: () => Effect.die("Unexpected image read"),
  runningScripts: () => Effect.succeed({ data: [] }),
  cancelScript: () => Effect.void,
};

// Retires an owner's process by shutting the owner down past its bound, its exit unconfirmed.
const shutDownUnconfirmed = (scope: Scope.Closeable) =>
  Effect.gen(function* () {
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
      startImmediately: true,
    });
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(closing);
  });

it.effect("keys both OpenCode generations of an instance alike, and each directory it uses", () =>
  Effect.gen(function* () {
    const environment = { HOME: "/synthetic/home-keys" };
    expect(yield* keysFor("opencode-keys", environment)).toEqual([
      "opencode:instance:opencode-keys",
      "opencode:directory:/synthetic/home-keys/.local/share/opencode",
      "opencode:directory:/synthetic/home-keys/.local/state/opencode",
      "opencode:directory:/synthetic/home-keys/.config/opencode",
    ]);
    // OpenCode resolves relative locations against its working directory.
    expect(
      yield* keysFor("opencode-keys", {
        HOME: "/synthetic/home-keys",
        XDG_DATA_HOME: "data",
        OPENCODE_CONFIG_DIR: "/synthetic/custom-config/",
      }),
    ).toEqual([
      "opencode:instance:opencode-keys",
      `opencode:directory:${directory}/data/opencode`,
      "opencode:directory:/synthetic/home-keys/.local/state/opencode",
      "opencode:directory:/synthetic/home-keys/.config/opencode",
      "opencode:directory:/synthetic/custom-config",
    ]);
  }),
);

it.effect("fences an instance's OpenCode 2 server behind its retiring OpenCode 1 process", () =>
  Effect.gen(function* () {
    const environment = { HOME: "/synthetic/home-upgrade" };
    const starts: Array<string> = [];
    const v1Exit = yield* Deferred.make<number>();
    yield* Effect.gen(function* () {
      const v1Scope = yield* Scope.make();
      const v1 = yield* OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory,
        environment,
        retirementKeys: yield* keysFor("opencode-upgrade", environment),
      }).pipe(
        Effect.provideService(Scope.Scope, v1Scope),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, makeRuntime("v1", starts, v1Exit)),
      );
      yield* v1.withServer(Effect.succeed);
      yield* shutDownUnconfirmed(v1Scope);

      // The rebuilt instance now runs OpenCode 2 and computes its keys the same way.
      const v2 = yield* OpenCode2Server.make({
        binaryPath: "opencode",
        serverUrl: "",
        serverPassword: "",
        directory,
        environment,
        retirementKeys: yield* keysFor("opencode-upgrade", environment),
      }).pipe(
        Effect.provideService(OpenCode2Client, { connect: () => Effect.succeed(openCode2Api) }),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, makeRuntime("v2", starts)),
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const fenced = yield* v2
        .withConnection((connection) => Effect.succeed(connection.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");
      expect(starts).toEqual(["v1"]);

      yield* Deferred.succeed(v1Exit, 0);
      expect(yield* v2.withConnection((connection) => Effect.succeed(connection.version))).toBe(
        "2.0.28",
      );
      expect(starts).toEqual(["v1", "v2"]);
    }).pipe(Effect.ensuring(Deferred.succeed(v1Exit, 0)), Effect.scoped);
  }),
);

it.effect("fences distinct instances that share an OpenCode data directory", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const firstExit = yield* Deferred.make<number>();
    const ownerFor = (
      label: string,
      instanceId: string,
      environment: NodeJS.ProcessEnv,
      scope: Scope.Scope,
      heldExit?: Deferred.Deferred<number>,
    ) =>
      Effect.gen(function* () {
        return yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory,
          environment,
          retirementKeys: yield* keysFor(instanceId, environment),
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(
            OpenCodeRuntime.OpenCodeRuntime,
            makeRuntime(label, starts, heldExit),
          ),
        );
      });
    yield* Effect.gen(function* () {
      const firstScope = yield* Scope.make();
      const first = yield* ownerFor(
        "first",
        "opencode-first",
        { HOME: "/synthetic/home-first" },
        firstScope,
        firstExit,
      );
      yield* first.withServer(Effect.succeed);
      yield* shutDownUnconfirmed(firstScope);

      // Another instance with its own home, whose data directory is the first one's.
      const sharing = yield* ownerFor(
        "sharing",
        "opencode-sharing",
        { HOME: "/synthetic/home-sharing", XDG_DATA_HOME: "/synthetic/home-first/.local/share" },
        yield* Scope.Scope,
      );
      const fenced = yield* sharing
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");

      // An instance with none of those directories is not held back.
      const separate = yield* ownerFor(
        "separate",
        "opencode-separate",
        { HOME: "/synthetic/home-separate" },
        yield* Scope.Scope,
      );
      yield* separate.withServer(Effect.succeed);
      expect(starts).toEqual(["first", "separate"]);

      yield* Deferred.succeed(firstExit, 0);
      yield* sharing.withServer(Effect.succeed);
      expect(starts).toEqual(["first", "separate", "sharing"]);
    }).pipe(Effect.ensuring(Deferred.succeed(firstExit, 0)), Effect.scoped);
  }),
);
