/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import { cliReleaseIndexPageUrl } from "@t3tools/shared/cliRelease";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Fiber from "effect/Fiber";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";
import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as PinnedRuntime from "../cloud/pinnedRuntime.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerRuntimeState from "../serverRuntimeState.ts";
import { JONES_BOOT_SERVICE_IDENTITY } from "../jones/hostService/identity.ts";
import {
  assertReleaseUpdateAllowed,
  isJonesBootServiceCgroup,
  repointLauncher,
  resolveMirrorVersion,
  resolveNewestVersion,
  runUpdate,
} from "./update.ts";

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const emptyBootServiceLayer = (input: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-service-home-" });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (command) =>
          command.command === "busctl"
            ? Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected boot service command: ${command.command}`),
      });
      return BootService.layer({
        baseDir: input.baseDir,
        logsDir: input.logsDir,
        cliVersion: "0.0.0",
        identity: BootService.UPSTREAM_BOOT_SERVICE_IDENTITY,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected boot service http request")),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

const unusedProcessRunnerLayer = Layer.succeed(
  ProcessRunner.ProcessRunner,
  ProcessRunner.ProcessRunner.of({
    run: () => Effect.die("unexpected process run"),
  }),
);

afterEach(() => vi.restoreAllMocks());

it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/pingdotgg/t3code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(`${page}/${url.searchParams.get("per_page")}`);
      const tag_name = page === "1" ? "v1.2.4-preview.20260101.1" : "v1.2.3";
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([{ tag_name }])));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3");
    assert.deepStrictEqual(pages, ["1/20", "1/100", "2/100"]);
  }),
);

it.effect(
  "uses --github-token to resolve draft preview releases and explains auth when missing",
  () =>
    Effect.gen(function* () {
      const authHeaders: Array<string | undefined> = [];
      const httpClient = HttpClient.make((request) => {
        authHeaders.push(request.headers.authorization);
        const releases =
          request.headers.authorization === "Bearer cli-token"
            ? [
                { tag_name: "v1.2.5", draft: true },
                { tag_name: "v1.2.5-preview.20261112.4603", draft: true },
                { tag_name: "v1.2.4" },
              ]
            : [{ tag_name: "v1.2.4" }];
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(releases)));
      });

      const previewVersion = yield* resolveNewestVersion("preview", "cli-token").pipe(
        Effect.provideService(HostProcess.Environment, { GH_TOKEN: "env-token" }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      assert.equal(previewVersion, "1.2.5-preview.20261112.4603");
      assert.deepStrictEqual(authHeaders, ["Bearer cli-token"]);

      // Stable still ignores draft releases even when authenticated.
      const stableVersion = yield* resolveNewestVersion("stable", "cli-token").pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      assert.equal(stableVersion, "1.2.4");

      const unauthenticated = yield* resolveNewestVersion("preview").pipe(
        Effect.flip,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([]))),
          ),
        ),
      );
      assert.equal(
        unauthenticated.message,
        `No published preview release was found in ${cliReleaseIndexPageUrl(1)}. If it's behind auth, run \`t3 update --channel preview --github-token $(gh auth token)\`.`,
      );

      const rejected = yield* resolveNewestVersion("preview", "bad-token").pipe(
        Effect.flip,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Unauthorized", { status: 401 })),
            ),
          ),
        ),
      );
      assert.include(rejected.message, "GitHub rejected the provided token");
    }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/t3code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.equal(
      yield* resolve("stable", "win32", "x64", "'version': '1.4.0'\nfiles: []\n"),
      "1.4.0",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/t3code/latest-mac.yml?token=abc",
      "https://updates.example.com/t3code/nightly-linux-arm64.yml?token=abc",
      "https://updates.example.com/t3code/latest.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.layer(NodeServices.layer)("t3 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly channel?: "stable" | "nightly"; readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
          unusedProcessRunnerLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages T3 Code updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "nightly" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "stable", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages T3 Code updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/t3code" },
        { channel: "stable" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update launcher", (it) => {
  it.effect("refuses version-only updates of a preview or desktop-owned home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qualified-update-" });
      assert.equal(
        (yield* assertReleaseUpdateAllowed(root, "0.0.44-preview.20261002.101.2").pipe(Effect.flip))
          ._tag,
        "CliUpdateError",
      );
      yield* assertReleaseUpdateAllowed(root, "0.0.44");
      yield* fs.makeDirectory(path.join(root, "runtime"));
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-state.json"),
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"0.0.44-preview.20261002.101.2"}`,
      );
      assert.equal(
        (yield* assertReleaseUpdateAllowed(root, "0.0.44").pipe(Effect.flip))._tag,
        "CliUpdateError",
      );
      yield* fs.writeFileString(path.join(root, "runtime", "jones-active-install.json"), "{}");
      assert.equal(
        (yield* assertReleaseUpdateAllowed(root, "0.0.44").pipe(Effect.flip))._tag,
        "CliUpdateError",
      );
    }).pipe(Effect.scoped),
  );
  it.effect.each([
    { via: "the physical T3 home", symlinked: false },
    { via: "a symlink to the T3 home", symlinked: true },
    { via: "an alias to the launcher", symlinked: false, throughAlias: true },
  ])("updates the version a legacy symlink runs using $via", ({ symlinked, throughAlias }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }));
      const home = path.join(root, "home");
      const alias = path.join(root, "home-link");
      const baseDir = symlinked ? alias : home;
      const oldExe = path.join(home, "runtime/versions/1.0.0/t3");
      const newExe = path.join(baseDir, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(home);
      if (symlinked) yield* fs.symlink(home, alias);
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const command = throughAlias ? path.join(root, "t3") : launcher;
      if (throughAlias) yield* fs.symlink("bin/t3", command);
      const script = path.join(root, "bin/t3-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: command,
        baseDir,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      if (throughAlias) assert.equal(yield* fs.readLink(command), "bin/t3");
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "t3.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", "t3.cmd");
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", "t3.cmd");
      const wrapped = `@echo off\r\nset T3_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "t3.exe");
        const targetEntryPath = path.join(linkedHome, "runtime", "versions", "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "t3.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "t3.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "t3");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/t3");
        const alias = path.join(root, "alias/t3");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/t3");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/t3");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/t3\n" },
    { name: "Windows launcher records", recorded: "C:\\t3.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after t3 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "t3"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the T3 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "t3");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/t3"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/t3"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches t3.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/t3"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const copy = path.join(root, "copy/t3");
      const foreign = path.join(root, "foreign/t3");
      const elsewhere = path.join(root, "elsewhere/t3");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/t3");
      const otherLauncher = path.join(root, "other/bin/t3");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/t3"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

// Without terminals, update skips its restart prompt whatever runs the test.
const withoutTerminals = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: false });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

it.layer(NodeServices.layer)("t3 update with a background service", (it) => {
  it.effect(
    "binds target installation to the same home and unit and refuses unresolved system ownership",
    () =>
      Effect.gen(function* () {
        for (const scenario of [
          "bound",
          "managed-cgroup",
          "suffix-cgroup",
          "foreign-home",
          "foreign-unit",
          "unknown-home",
          "damaged-system",
          "missing-system",
        ] as const) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-update-binding-" });
          const version = packageJson.version;
          const cgroupScenario = scenario === "managed-cgroup" || scenario === "suffix-cgroup";
          const statePath = path.join(baseDir, "server-runtime.json");
          if (cgroupScenario) {
            yield* fs.writeFileString(
              statePath,
              JSON.stringify({
                version: 1,
                pid: 4242,
                port: 43129,
                origin: "http://127.0.0.1:43129",
                startedAt: "2026-11-17T00:00:00.000Z",
                serviceManaged: false,
              }),
            );
          }
          const syntheticFs = FileSystem.FileSystem.of({
            ...fs,
            readFileString: (file, encoding) =>
              file === "/proc/4242/cgroup"
                ? Effect.succeed(
                    `0::/user.slice/user@1000.service/app.slice/${scenario === "managed-cgroup" ? "jones-code.service/child" : "jones-code.service-other"}\n`,
                  )
                : file === "/proc/self/cgroup"
                  ? Effect.succeed("0::/user.slice/user@1000.service/session.scope\n")
                  : file.startsWith("/proc/")
                    ? Effect.die(`unexpected synthetic proc read: ${file}`)
                    : fs.readFileString(file, encoding),
            readDirectory: (directory) =>
              directory === "/proc"
                ? Effect.succeed([])
                : directory.startsWith("/proc/")
                  ? Effect.die(`unexpected synthetic proc directory: ${directory}`)
                  : fs.readDirectory(directory),
            readLink: (file) =>
              file.startsWith("/proc/")
                ? Effect.die(`unexpected synthetic proc link: ${file}`)
                : fs.readLink(file),
          });
          const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
          yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
          yield* fs.writeFileString(runtime.entryPath, "");
          yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
          yield* fs.makeDirectory(path.join(baseDir, "jones"));
          yield* fs.writeFileString(
            path.join(baseDir, "jones", "host-service.json"),
            JSON.stringify({ schema: 1, port: 43129 }),
          );
          if (scenario === "damaged-system") {
            yield* fs.writeFileString(
              path.join(baseDir, "runtime", "jones-system-adoption.json"),
              "{}",
            );
          }
          const unitPath = path.join(baseDir, "jones-code.service");
          const logPath = path.join(baseDir, "boot-service.log");
          // An unknown home omits the field rather than storing an explicit undefined.
          const statusAt = (
            installedBaseDir: string | undefined,
          ): BootService.BootServiceStatus => ({
            supported: true,
            installed: true,
            current: false,
            installedVersion: "0.0.1",
            ...(installedBaseDir === undefined ? {} : { installedBaseDir }),
            unitPath,
            logPath,
          });
          const initialStatus = statusAt(baseDir);
          let initialInstalls = 0;
          let targetInstalls = 0;
          const initial = Layer.mock(BootService.BootService, {
            status: Effect.succeed(initialStatus),
            install: () =>
              Effect.sync(() => {
                initialInstalls++;
                return { program: ["wrong-initial-runtime"], baseDir, unitPath, logPath };
              }),
          });
          const target = Layer.mock(BootService.BootService, {
            status: Effect.succeed({
              ...statusAt(
                scenario === "foreign-home"
                  ? `${baseDir}/foreign`
                  : scenario === "unknown-home"
                    ? undefined
                    : baseDir,
              ),
              unitPath: scenario === "foreign-unit" ? `${baseDir}/t3code.service` : unitPath,
            }),
            install: (options) =>
              Effect.sync(() => {
                assert.deepStrictEqual(options, { allowDowngrade: false, start: true });
                targetInstalls++;
                return { program: [runtime.entryPath], baseDir, unitPath, logPath };
              }),
          });
          const targetLayer = vi.spyOn(BootService, "layer").mockReturnValue(target);
          const alive = vi.spyOn(ServerRuntimeState, "isProcessAlive").mockReturnValue(true);
          const runtimeStage = vi
            .spyOn(PinnedRuntime, "ensurePinnedRuntimeInstalled")
            .mockImplementation((input) => {
              assert.equal(input.baseDir, baseDir);
              assert.equal(input.version, version);
              return input.validate(runtime).pipe(Effect.as(runtime));
            });
          const runner = ProcessRunner.ProcessRunner.of({
            run: (input) =>
              unrelatedLsof.run(input).pipe(
                Effect.map((result) => {
                  if (input.args?.includes("__service-preflight") === true) {
                    return {
                      ...result,
                      stdout: JSON.stringify({
                        status: "ready",
                        version,
                        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                      }),
                    };
                  }
                  if (input.args?.includes("--version") === true) {
                    return { ...result, stdout: `t3 v${version}\n` };
                  }
                  return result;
                }),
              ),
          });
          try {
            const { error, output } = yield* runUpdate({
              baseDir,
              logsDir: baseDir,
              databasePath: path.join(baseDir, "db.sqlite"),
              serverRuntimeStatePath: statePath,
              channel: undefined,
              requestedVersion: version,
              allowDowngrade: false,
              assumeYes: true,
            }).pipe(
              Effect.match({ onSuccess: () => undefined, onFailure: (cause) => cause.message }),
              Effect.zipWith(TestConsole.logLines, (error, lines) => ({
                error,
                output: lines.join("\n"),
              })),
              Effect.provide(
                Layer.mergeAll(
                  initial,
                  Layer.succeed(ProcessRunner.ProcessRunner, runner),
                  ManagedPolicy.layerTest(),
                  Layer.fresh(TestConsole.layer),
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("unexpected network request")),
                  ),
                ),
              ),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(FileSystem.FileSystem, syntheticFs),
              Effect.provideService(HostProcess.UserId, 1000),
              Effect.provideService(HostProcess.ExecutablePath, "/synthetic/cli"),
              Effect.provideService(HostProcess.IsExecutable, false),
              Effect.provideService(
                HostProcess.Environment,
                scenario === "missing-system" ? { T3_BOOT_SERVICE_SCOPE: "system" } : {},
              ),
            );
            assert.equal(initialInstalls, 0);
            if (scenario === "bound" || cgroupScenario) {
              assert.equal(error, undefined);
              assert.equal(targetInstalls, 1);
            } else {
              assert.equal(targetInstalls, 0);
              assert.include(
                error ?? "",
                scenario === "damaged-system"
                  ? "adoption receipt"
                  : scenario === "missing-system"
                    ? "no completed system adoption receipt"
                    : "binding changed or could not be verified",
              );
            }
            if (cgroupScenario) {
              assert.equal(
                output.includes("A server started by hand is still running"),
                scenario === "suffix-cgroup",
              );
            }
            if (scenario === "damaged-system" || scenario === "missing-system") {
              assert.equal(targetLayer.mock.calls.length, 0);
            } else {
              assert.deepStrictEqual(
                targetLayer.mock.calls.map(([input]) => input),
                [
                  {
                    baseDir,
                    logsDir: baseDir,
                    cliVersion: version,
                    identity: JONES_BOOT_SERVICE_IDENTITY,
                    allowEnableLinger: false,
                    environment: {
                      T3CODE_HOST: "127.0.0.1",
                      T3CODE_PORT: "43129",
                      T3CODE_TAILSCALE_SERVE: "false",
                    },
                  },
                ],
              );
            }
          } finally {
            targetLayer.mockRestore();
            runtimeStage.mockRestore();
            alive.mockRestore();
          }
        }
      }),
  );

  it.effect("names the version a service with a pending restart still runs", () =>
    Effect.gen(function* () {
      yield* withoutTerminals;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3 update " });
      const version = packageJson.version;
      const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
      const unitPath = path.join(baseDir, "t3code.service");
      const logPath = path.join(baseDir, "boot-service.log");
      // An earlier `t3 update` pointed the service at this version without restarting it.
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: true,
          current: false,
          installedVersion: version,
          installedBaseDir: baseDir,
          problems: ["restart-pending"],
          unitPath,
          logPath,
        }),
        install: () => Effect.succeed({ program: [runtime.entryPath], baseDir, unitPath, logPath }),
      });
      const targetLayer = vi.spyOn(BootService, "layer").mockReturnValue(service);
      vi.spyOn(PinnedRuntime, "ensurePinnedRuntimeInstalled").mockImplementation((input) => {
        assert.equal(input.baseDir, baseDir);
        assert.equal(input.version, version);
        return input.validate(runtime).pipe(Effect.as(runtime));
      });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          input.args?.includes("__service-preflight") === true
            ? unrelatedLsof.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: JSON.stringify({
                    status: "ready",
                    version,
                    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                  }),
                })),
              )
            : unrelatedLsof.run(input),
      });

      const output = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: version,
        allowDowngrade: false,
        assumeYes: false,
      }).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.include(
        output,
        `Background service still running the version before ${version}. Run \`t3 service restart\` when you are ready to switch it to ${version}.`,
      );
      // The home holds a space, so the printed command is quoted to paste into a shell.
      assert.include(output, `  Run '${runtime.entryPath}'`);
      assert.equal(targetLayer.mock.calls.length, 1);
      assert.deepStrictEqual(targetLayer.mock.calls[0]?.[0], {
        baseDir,
        logsDir: baseDir,
        cliVersion: version,
        identity: JONES_BOOT_SERVICE_IDENTITY,
        allowEnableLinger: false,
      });
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("suggests rerunning with --github-token when an unauthenticated release 404s", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-404-" });
      const requests: string[] = [];
      const releaseBaseUrl = "https://releases.example/download";
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "t3code.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requests.push(request.url);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {
          PATH: "",
          T3CODE_RELEASE_BASE_URL: releaseBaseUrl,
        }),
      );

      assert.deepEqual(requests, [`${releaseBaseUrl}/v99.0.0/SHA256SUMS`]);
      assert.equal(
        error.message,
        "No release archive was found for t3@99.0.0. If it's behind auth, run `t3 update 99.0.0 --yes --github-token $(gh auth token)`.",
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("does not blame GH_TOKEN when a custom release base URL answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-mirror-401-" });
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                assert.isUndefined(request.headers.authorization);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(error.message, "GitHub rejected");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        GH_TOKEN: "gh-secret",
        T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code",
      }),
    ),
  );
});

describe("t3 update release source", () => {
  // Upstream checks a short recent page before walking full pages from page one.
  const recentStablePage = cliReleaseIndexPageUrl(1, 20);
  it.effect("walks only the configured source pages to find a stable release", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        const releases =
          requests.length === 1
            ? [{ tag_name: "v2.0.0-nightly.20261001.1" }, { tag_name: "v2.0.0-preview.20261001.1" }]
            : [{ tag_name: "v1.9.0", draft: true }, { tag_name: "v1.8.0" }];
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify(releases))),
        );
      });
      const version = yield* resolveNewestVersion("stable").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.equal(version, "1.8.0");
      assert.deepStrictEqual(requests, [recentStablePage, cliReleaseIndexPageUrl(1)]);
    }),
  );

  it.effect.each(["nightly", "preview"] as const)(
    "selects the %s channel from the configured source",
    (channel) =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify([
                  { tag_name: "v2.0.0" },
                  { tag_name: "v2.0.0-nightly.20261001.1" },
                  { tag_name: "v2.0.0-preview.20261001.1" },
                ]),
              ),
            ),
          );
        });
        const version = yield* resolveNewestVersion(channel).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        assert.equal(version, `2.0.0-${channel}.20261001.1`);
        assert.deepStrictEqual(requests, [
          channel === "nightly" ? cliReleaseIndexPageUrl(1, 5) : cliReleaseIndexPageUrl(1),
        ]);
      }),
  );

  it.effect.each([404, 503])(
    "names the configured source when unavailable (%s), without fallback",
    (status) =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status })));
        });
        const error = yield* resolveNewestVersion("stable").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.flip,
        );
        assert.equal(error.reason, `Could not list t3 releases from ${recentStablePage}.`);
        assert.deepStrictEqual(requests, [recentStablePage]);
      }),
  );

  it.effect("names the configured source on timeout, without fallback", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.never;
      });
      const lookup = yield* resolveNewestVersion("stable").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(30));
      const error = yield* Fiber.join(lookup);
      assert.equal(error.reason, `Timed out listing t3 releases from ${recentStablePage}.`);
      assert.deepStrictEqual(requests, [recentStablePage]);
    }),
  );

  it.effect.each(["not json", "{}", '[{"draft":false}]'])(
    "names the configured source for malformed index %s, without fallback",
    (body) =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
        });
        const error = yield* resolveNewestVersion("stable").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.flip,
        );
        assert.equal(
          error.reason,
          `The t3 release index from ${recentStablePage} had an unexpected shape.`,
        );
        assert.deepStrictEqual(requests, [recentStablePage]);
      }),
  );

  it.effect("names the configured source when the channel is unpublished, without fallback", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("[]")));
      });
      const error = yield* resolveNewestVersion("preview").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.flip,
      );
      assert.include(
        error.reason,
        `No published preview release was found in ${cliReleaseIndexPageUrl(1)}.`,
      );
      assert.deepStrictEqual(requests, [cliReleaseIndexPageUrl(1)]);
    }),
  );

  it.effect(
    "bounds pagination to ten configured source pages when the channel is unpublished",
    () =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify([{ tag_name: "v2.0.0-nightly.20261001.1" }])),
            ),
          );
        });
        const error = yield* resolveNewestVersion("stable").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.flip,
        );
        assert.equal(
          error.reason,
          `No published stable release was found in ${cliReleaseIndexPageUrl(1)}.`,
        );
        assert.deepStrictEqual(requests, [
          recentStablePage,
          ...Array.from({ length: 10 }, (_, index) => cliReleaseIndexPageUrl(index + 1)),
        ]);
      }),
  );
});

it("recognizes only the Jones service cgroup for legacy server lineage", () => {
  assert.isTrue(
    isJonesBootServiceCgroup("0::/user.slice/user-501.slice/app.slice/jones-code.service"),
  );
  assert.isTrue(isJonesBootServiceCgroup("1:name=systemd:/user.slice/jones-code.service/worker"));
  assert.isFalse(isJonesBootServiceCgroup("0::/user.slice/t3code.service"));
  assert.isFalse(isJonesBootServiceCgroup("0::/user.slice/not-jones-code.service"));
  assert.isFalse(isJonesBootServiceCgroup("0::/user.slice/jones-code.service-extra"));
});

it("recognizes only the exact adopted system unit outside the user hierarchy", () => {
  assert.isTrue(
    isJonesBootServiceCgroup("0::/system.slice/t3code.service/child", "t3code.service"),
  );
  assert.isTrue(
    isJonesBootServiceCgroup(
      "0::/hostdev.slice/host-tooling-t3.service",
      "host-tooling-t3.service",
    ),
  );
  assert.isFalse(isJonesBootServiceCgroup("0::/system.slice/not-t3code.service", "t3code.service"));
  assert.isFalse(
    isJonesBootServiceCgroup(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/t3code.service",
      "t3code.service",
    ),
  );
});
