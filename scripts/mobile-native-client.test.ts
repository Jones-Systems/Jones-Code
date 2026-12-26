import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeOS from "node:os";

import { nativeBuildInvocation, nativeBuildJobs } from "./jones/nativeBuildLimits.ts";
import {
  NativeClientError,
  nativeBuildMode,
  resolveArtifact,
  runBuildTool,
} from "./mobile-native-client.ts";

const fingerprint = "b".repeat(40);
// No PATH and no shared cache: a build or Blacksmith dispatch that slips through fails fast.
const isolatedHome = (environment: Record<string, string> = {}, marker = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
    if (marker) {
      yield* fs.makeDirectory(path.join(home, ".config/t3-task-cache"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".config/t3-task-cache/remote-only"), "");
    }
    const env = { HOME: home, PATH: "", T3_NATIVE_CLIENT_CACHE: "off", ...environment };
    return { fs, path, home, env };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))(
  "remote-only builds",
  (it) => {
    it.effect("the marker wins over T3_NATIVE_CLIENT_BUILD=local", () =>
      Effect.gen(function* () {
        const mode = (environment: Record<string, string>, marker: boolean) =>
          isolatedHome(environment, marker).pipe(
            Effect.flatMap(({ home, env }) =>
              nativeBuildMode(home).pipe(Effect.provideService(HostProcess.Environment, env)),
            ),
            Effect.map((result) => result.mode),
          );
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, true), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "remote" }, false), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, false), "local");
        assert.strictEqual(yield* mode({}, false), "default");
      }),
    );

    it.effect("keeps local builds off if the marker cannot be checked", () =>
      Effect.gen(function* () {
        const { home, env, fs, path } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" });
        yield* fs.writeFileString(path.join(home, ".config"), "not a directory");
        const result = yield* nativeBuildMode(home).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(result.mode, "remote");
      }),
    );

    it.effect("fails with next steps instead of building after a miss", () =>
      Effect.gen(function* () {
        const { env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" }, true);
        const error = yield* resolveArtifact(home, "android", "arm64-v8a", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Effect.flip,
        );
        assert.instanceOf(error, NativeClientError);
        assert.include(error.message, "never builds one (~/.config/t3-task-cache/remote-only");
        assert.include(error.message, "bash infra/task-cache/install.sh");
        assert.include(error.message, "vp run mobile:install android --prepare --abi arm64-v8a");
      }),
    );

    it.effect("still uses a client that is already cached here", () =>
      Effect.gen(function* () {
        const { fs, path, env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "remote" });
        const directory = path.join(
          home,
          ".cache/t3code/native-clients/artifacts/android/development-x86_64",
          fingerprint,
        );
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "app-debug.apk"), "apk");
        const artifact = yield* resolveArtifact(home, "android", "x86_64", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(artifact.source, "local");
      }),
    );
  },
);

it("build jobs default to a third of the CPUs and never exceed six", () => {
  assert.deepStrictEqual(
    [1, 2, 8, 12, 18, 64].map((cpus) => nativeBuildJobs(undefined, cpus)),
    [1, 1, 2, 4, 6, 6],
  );
  assert.strictEqual(nativeBuildJobs("2", 12), 2);
  assert.strictEqual(nativeBuildJobs("64", 12), 6);
  for (const invalid of ["", "0", "-1", "all", "1.5"])
    assert.strictEqual(nativeBuildJobs(invalid, 12), 4);
});

it("xcodebuild tells the build nested in expo-modules-jsi to stay at two jobs", () => {
  const { args } = nativeBuildInvocation("xcodebuild", ["build"], {
    jobs: 6,
    platform: "darwin",
    gradlew: "gradlew",
  });
  assert.include(args, "JONES_NESTED_XCODE_JOBS=2");
});

it("gradle gets bounded workers and a low-priority daemon, without stacking nice", () => {
  const gradle = (platform: NodeJS.Platform) =>
    nativeBuildInvocation("gradle", ["app:assembleDebug"], {
      jobs: 4,
      platform,
      gradlew: "gradlew",
    });
  assert.deepStrictEqual(gradle("linux"), {
    program: "gradlew",
    args: ["app:assembleDebug", "--max-workers=4", "--priority=low"],
    nice: false,
  });
  assert.deepStrictEqual(gradle("win32").args, ["app:assembleDebug", "--max-workers=4"]);
});

it.layer(NodeServices.layer)("heavy build commands", (it) => {
  it.effect("run at low priority with children, and xcodebuild gets the job cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "native-build-tools-" });
      // Each fake tool records its arguments and the priority a child process sees.
      for (const tool of ["pod", "xcrun"]) {
        const file = path.join(directory, tool);
        yield* fs.writeFileString(
          file,
          `#!/bin/sh\necho "$@" > ${tool}.args\nsh -c 'nice; :' > ${tool}.nice\n`,
        );
        yield* fs.chmod(file, 0o755);
      }
      const environment = yield* HostProcess.Environment;
      const run = (tool: "pod" | "xcodebuild", args: string[]) =>
        runBuildTool(tool, args, directory).pipe(
          Effect.provideService(HostProcess.Environment, {
            ...environment,
            PATH: `${directory}:${environment.PATH}`,
            T3_NATIVE_CLIENT_JOBS: "1",
          }),
        );
      yield* run("pod", ["install"]);
      yield* run("xcodebuild", ["-scheme", "App", "build"]);
      const read = (name: string) =>
        fs.readFileString(path.join(directory, name)).pipe(Effect.map((text) => text.trim()));
      const expected = String(Math.min(19, NodeOS.getPriority() + 10));
      assert.strictEqual(yield* read("pod.nice"), expected);
      assert.strictEqual(yield* read("xcrun.nice"), expected);
      assert.strictEqual(yield* read("pod.args"), "install");
      assert.strictEqual(
        yield* read("xcrun.args"),
        "xcodebuild -jobs 1 -scheme App build SWIFT_USE_PARALLEL_WHOLE_MODULE_OPTIMIZATION=NO JONES_NESTED_XCODE_JOBS=1",
      );
    }),
  );
});
