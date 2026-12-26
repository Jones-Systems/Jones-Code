/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import packageJson from "../../package.json" with { type: "json" };
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  runUninstall,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);

const makeSystemdProcessRunner = () =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.succeed({
        stdout: "",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(input.command === "busctl" ? 1 : 0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });

it.layer(layerTest)("t3 uninstall command", (it) => {
  it.effect("names another home's service it leaves installed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-service-home-" });
      const unitPath = path.join(
        home,
        ".config",
        "systemd",
        "user",
        BootService.BOOT_SERVICE_UNIT_FILE,
      );
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        BootService.renderBootServiceUnit({
          program: ["/home/me/.t3/runtime/versions/1.0.0/t3", "__service-launcher"],
          baseDir: "/home/me/.t3",
          logPath: "/home/me/.t3/userdata/logs/boot-service.log",
          unitPath,
        }),
      );
      const bootServiceLayer = BootService.layer({
        baseDir,
        logsDir: path.join(baseDir, "userdata", "logs"),
        cliVersion: packageJson.version,
        identity: BootService.UPSTREAM_BOOT_SERVICE_IDENTITY,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, makeSystemdProcessRunner()),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } })),
          ),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(bootServiceLayer),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.include(output, "--base-dir '/home/me/.t3'");
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "removes a pre-recording install's command when run through npx",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
        const baseDir = path.join(home, ".t3");
        const entry = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        const installed = entry("0.1.0");
        for (const executable of [installed, entry(packageJson.version)]) {
          yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
          yield* fs.writeFileString(executable, "", { mode: 0o755 });
        }
        const binDir = path.join(home, ".local/bin");
        const launcher = path.join(binDir, "t3");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.symlink(installed, launcher);
        const alias = path.join(home, "alias-bin/t3");
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.symlink(launcher, alias);
        const bootServiceLayer = BootService.layer({
          baseDir,
          logsDir: path.join(baseDir, "userdata", "logs"),
          cliVersion: packageJson.version,
          identity: BootService.UPSTREAM_BOOT_SERVICE_IDENTITY,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProcessRunner.ProcessRunner, makeSystemdProcessRunner()),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.UserId, 1000),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } })),
            ),
          ),
        );

        yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--yes",
        ]).pipe(
          Effect.provide(bootServiceLayer),
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(alias)}:${binDir}`,
          }),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, entry(packageJson.version)),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        );

        assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime")));
        assert.isFalse(yield* fs.exists(path.join(baseDir, "userdata")));
        for (const link of [launcher, alias]) {
          assert.isFalse(yield* fs.readLink(link).pipe(Effect.isSuccess), link);
        }
      }),
  );
});

it.layer(NodeServices.layer)("t3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/t3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/t3");
      const copy = path.join(root, "copy/t3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/t3");
      const theirs = path.join(root, "other/bin/t3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(yield* findOwnedLauncher({ launchedAs: ours, versionsDir }), ours);
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, "t3");
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      assert.equal(
        yield* findOwnedLauncher({ launchedAs: exe, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
        ),
        script,
      );
      const editedScript = path.join(scriptDir, "t3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, "t3.cmd");
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/t3-alias");
      const pruned = path.join(root, "bin/t3-pruned");
      const scriptThroughAlias = path.join(scriptDir, "t3-alias");
      const prunedScript = path.join(scriptDir, "t3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/t3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/t3"), pruned);
      yield* fs.writeFileString(
        scriptThroughAlias,
        posixLauncherScript(path.join(root, "alias/runtime/versions/1.0.0/t3")),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        prunedScript,
        posixLauncherScript(path.join(versionsDir, "0.9.0/t3")),
        { mode: 0o755 },
      );
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/t3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          scriptThroughAlias,
          prunedScript,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
          scriptThroughAlias,
          prunedScript,
        ]);
      }

      // On Windows only an unedited t3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/t3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      // A shim written through a junctioned home names the junction, not the real path.
      const cmdThroughAlias = path.join(root, "bin/t3-alias.cmd");
      const aliasExe = path.join(root, "alias/runtime/versions/1.0.0/t3");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(cmdThroughAlias, `@echo off\r\n"${aliasExe}" %*`);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        `${cmd}\r\n${edited}\r\n${cmdThroughAlias}\r\n`,
      );
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd, cmdThroughAlias],
      );
      assert.equal(
        yield* fs
          .writeFileString(shim, `@echo off\r\n"${aliasExe}" %*`)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: aliasExe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          ),
        shim,
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "t3 uninstall has cmd.exe remove the runtime directory with System32 tools, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-" });
      const runtimeDir = path.join(root, "t3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "t3.exe"), "");

      // The directory `t3 uninstall` is run from holds its own `ping`, which must stay unused.
      const marker = path.join(root, "ping-ran.txt");
      yield* fs.writeFileString(path.join(root, "ping.cmd"), '@echo ran>"%~dp0ping-ran.txt"\r\n');
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd();
          process.chdir(root);
          return previous;
        }),
        (previous) => Effect.sync(() => process.chdir(previous)),
      );

      const child = spawnWindowsRemoval(yield* HostProcess.Environment, runtimeDir);
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
      assert.isFalse(yield* fs.exists(marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const ORDINARY_VERSION = "0.0.44";
const PREVIEW_VERSION = "0.0.44-preview.20261002.101.2";

/** An installed home with a service, a recorded launcher and one downloaded version. */
const seedInstalledHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-uninstall-home-" })
    .pipe(Effect.flatMap(fs.realPath));
  const runtimeDir = path.join(root, "runtime");
  const exe = path.join(runtimeDir, "versions", ORDINARY_VERSION, "t3");
  const launcher = path.join(root, "bin", "t3");
  yield* fs.makeDirectory(path.dirname(exe), { recursive: true });
  yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
  yield* fs.writeFileString(exe, "");
  yield* fs.symlink(exe, launcher);
  yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\n`);
  return { root, runtimeDir, launcher, exe, path, fs };
});

/** Runs uninstall without a terminal's prompt and reports what the service was asked to do. */
const uninstallHome = (
  root: string,
  input: { readonly version: string; readonly yes: boolean },
) => {
  const serviceUninstalls: Array<true> = [];
  const service = Layer.mock(BootService.BootService, {
    status: Effect.succeed<BootService.BootServiceStatus>({
      supported: true,
      installed: true,
      current: true,
      installedBaseDir: root,
      unitPath: `${root}/t3code.service`,
      logPath: `${root}/boot-service.log`,
    }),
    uninstall: Effect.sync(() => {
      serviceUninstalls.push(true);
      return true;
    }),
  });
  return runUninstall({ baseDir: root, version: input.version, assumeYes: input.yes }).pipe(
    Effect.provide(service),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, {}),
    Effect.exit,
    Effect.map((exit) => ({ exit, serviceUninstalls })),
  );
};

it.layer(NodeServices.layer)("t3 uninstall on a Jones-managed runtime", (it) => {
  const assertRefusedUntouched = (
    result: Effect.Success<ReturnType<typeof uninstallHome>>,
    home: Effect.Success<typeof seedInstalledHome>,
    expected: string,
  ) =>
    Effect.gen(function* () {
      assert.isTrue(result.exit._tag === "Failure");
      const text = String(result.exit._tag === "Failure" ? result.exit.cause : "");
      assert.include(text, "CliUninstallError");
      assert.include(text, expected);
      assert.include(text, "nothing was removed");
      assert.include(text, home.runtimeDir);
      assert.deepStrictEqual(result.serviceUninstalls, []);
      assert.isTrue(yield* home.fs.exists(home.exe));
      assert.isTrue(yield* home.fs.exists(home.path.join(home.runtimeDir, "launchers")));
      assert.equal(yield* home.fs.readLink(home.launcher), home.exe);
    });

  it.effect("refuses an admitted Jones install before any removal, even with --yes", () =>
    Effect.gen(function* () {
      const home = yield* seedInstalledHome;
      const record = home.path.join(home.runtimeDir, "jones-active-install.json");
      const evidence = home.path.join(home.runtimeDir, "jones-updates", "txn-1", "recovery.json");
      yield* home.fs.makeDirectory(home.path.dirname(evidence), { recursive: true });
      yield* home.fs.writeFileString(record, '{"generation":"g1"}');
      yield* home.fs.writeFileString(evidence, "recovery");

      for (const yes of [true, false]) {
        const result = yield* uninstallHome(home.root, { version: ORDINARY_VERSION, yes });
        yield* assertRefusedUntouched(
          result,
          home,
          "This is a Jones Code runtime managed by its host updater",
        );
        assert.equal(yield* home.fs.readFileString(record), '{"generation":"g1"}');
        assert.equal(yield* home.fs.readFileString(evidence), "recovery");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses service state that names a receipted or preview active version", () =>
    Effect.gen(function* () {
      const home = yield* seedInstalledHome;
      const stateFile = home.path.join(home.runtimeDir, "service-state.json");
      const writeState = (activeVersion: string) =>
        home.fs.writeFileString(
          stateFile,
          `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"${activeVersion}"}`,
        );

      // A Jones runtime receipt on the version the service runs.
      yield* writeState(ORDINARY_VERSION);
      yield* home.fs.writeFileString(
        home.path.join(
          home.runtimeDir,
          "versions",
          ORDINARY_VERSION,
          ".jones-runtime-receipt.json",
        ),
        "{}",
      );
      yield* assertRefusedUntouched(
        yield* uninstallHome(home.root, { version: "0.0.1", yes: true }),
        home,
        "managed by its host updater",
      );

      // A preview active version, with no receipt anywhere.
      yield* home.fs.remove(
        home.path.join(
          home.runtimeDir,
          "versions",
          ORDINARY_VERSION,
          ".jones-runtime-receipt.json",
        ),
      );
      yield* writeState(PREVIEW_VERSION);
      yield* assertRefusedUntouched(
        yield* uninstallHome(home.root, { version: "0.0.1", yes: true }),
        home,
        "managed by its host updater",
      );
      assert.isTrue(yield* home.fs.exists(stateFile));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses when the service state cannot be read, and for a preview t3", () =>
    Effect.gen(function* () {
      const home = yield* seedInstalledHome;
      const stateFile = home.path.join(home.runtimeDir, "service-state.json");
      yield* home.fs.writeFileString(stateFile, "{not json");
      yield* assertRefusedUntouched(
        yield* uninstallHome(home.root, { version: ORDINARY_VERSION, yes: true }),
        home,
        "could not be read",
      );
      assert.equal(yield* home.fs.readFileString(stateFile), "{not json");

      yield* home.fs.remove(stateFile);
      yield* assertRefusedUntouched(
        yield* uninstallHome(home.root, { version: PREVIEW_VERSION, yes: true }),
        home,
        "managed by its host updater",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("still uninstalls an ordinary home, whose service state is stable", () =>
    Effect.gen(function* () {
      const home = yield* seedInstalledHome;
      yield* home.fs.writeFileString(
        home.path.join(home.runtimeDir, "service-state.json"),
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"${ORDINARY_VERSION}"}`,
      );
      const result = yield* uninstallHome(home.root, { version: ORDINARY_VERSION, yes: true });
      assert.isTrue(result.exit._tag === "Success");
      assert.deepStrictEqual(result.serviceUninstalls, [true]);
      assert.isFalse(yield* home.fs.exists(home.runtimeDir));
      assert.isFalse(yield* home.fs.exists(home.launcher));
    }).pipe(Effect.scoped),
  );
});
