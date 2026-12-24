// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NetAddress from "effect/net/NetAddress";
import type {
  QualifiedTrialReceipt,
  QualifiedTrialRuntimeWitness,
} from "../jones/cloud/qualifiedStartup.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Semaphore from "effect/Semaphore";

import packageJson from "../../package.json" with { type: "json" };
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
} from "./serviceProtocol.ts";
import { generatedWindowsShimTarget, posixLauncherScript } from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import * as UpdateAdmission from "../jones/updates/UpdateAdmissionFence.ts";
import { FollowerLauncherAdmission } from "../jones/fleetUpdates/launcherAdmission.ts";
import { findActivationWithdrawal } from "../jones/updates/followerPolicy.ts";

function qualifiedFixture(protocol: 3 | 4 = 4, startupGateProtocol?: 1) {
  const fromVersion = "0.0.0-preview.20261002.100";
  const targetVersion = "0.0.0-preview.20261002.101.1";
  const receipt: QualifiedTrialReceipt = {
    protocol: 4,
    startupGateProtocol: 1,
    updateId: "qualified-trial",
    stagedHandle: "11111111-1111-4111-8111-111111111111",
    home: "/fixture",
    databasePath: "/fixture/userdata/statev2.sqlite",
    serviceUserdata: "/fixture/userdata",
    environmentId: "native-fixture",
    version: targetVersion,
    sourceSha: "a".repeat(40),
    sourceTree: "b".repeat(40),
    listener: { family: "IPv4", address: "127.0.0.1", port: 43123, scopeId: 0 },
    processId: 123,
    resumeHeld: true,
  };
  const qualified = {
    protocol: 1,
    stagedHandle: receipt.stagedHandle,
    binding: {
      baseDir: receipt.home,
      dbPath: receipt.databasePath,
      environmentId: receipt.environmentId,
      activeVersion: fromVersion,
      activeSourceSha: "c".repeat(40),
    },
    receipt: {
      protocol: 1,
      repository: "Jones-Systems/Jones-Code",
      channel: "jones-main",
      version: targetVersion,
      sourceSha: receipt.sourceSha,
      sourceTree: receipt.sourceTree,
      installedSourceSha: "c".repeat(40),
      runId: 101,
      runAttempt: 1,
      artifactId: 102,
      workflow: ".github/workflows/artifact-cli-linux.yml",
      artifactDigest: `sha256:${"d".repeat(64)}`,
      archiveSha256: "e".repeat(64),
      payloadSha256: "f".repeat(64),
      platform: "linux",
      architecture: "x64",
    },
  };
  const pending = {
    id: receipt.updateId,
    fromVersion,
    targetVersion,
    dbPath: receipt.databasePath,
    status: "pending",
    phase: "trial-ready",
    qualified,
  };
  const context = {
    protocol,
    childVersion: targetVersion,
    qualifiedUpdatesProtocol: 1,
    ...(startupGateProtocol === undefined ? {} : { startupGateProtocol }),
    update: pending,
  };
  const host = new FakeLauncherProcess(context);
  const events: string[] = [];
  const operations = {
    receipt: async () => {
      events.push("receipt");
      return receipt;
    },
    assertUnreserved: async () => {
      events.push("unreserved");
    },
    reserve: async () => {
      events.push("reserved");
    },
  };
  const witness: QualifiedTrialRuntimeWitness = {
    home: receipt.home,
    databasePath: receipt.databasePath,
    serviceUserdata: receipt.serviceUserdata,
    environmentId: receipt.environmentId,
    version: targetVersion,
    processId: receipt.processId,
    buildMetadata: {
      jonesSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: receipt.sourceSha,
        tree: receipt.sourceTree,
      },
    },
    listener: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  };
  const make = () =>
    makeClient(host, targetVersion).pipe(
      Effect.provideService(ServiceLauncherClient.QualifiedTrialOperations, operations),
    );
  return { host, context, pending, receipt, events, operations, witness, make };
}

class FakeLauncherProcess {
  readonly connected: boolean;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly sentSignal = Promise.withResolvers<void>();
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown, connected = true) {
    this.connected = connected;
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  send = (message: ServiceLauncherChildMessage, callback?: (error: Error | null) => void) => {
    this.sent.push(message);
    this.sentSignal.resolve();
    callback?.(null);
    return true;
  };

  on = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
  };

  off = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    this.#listeners.get(event)?.delete(listener);
  };

  listenerCount() {
    return [...this.#listeners.values()].reduce((count, listeners) => count + listeners.size, 0);
  }

  emit(message: ServiceLauncherParentMessage) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }
}

const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  Effect.gen(function* () {
    // requestUpdate hands off through the real fence owned by this test's scope.
    const fence = yield* UpdateAdmission.make;
    return yield* ServiceLauncherClient.make({ currentVersion }).pipe(
      Effect.provideService(UpdateAdmission.UpdateAdmissionFence, fence),
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
      Effect.provideService(HostProcess.Environment, host.env),
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );
  });

// regression: #34502 a remote update never replaces the launcher, so an installed one stays protocol 3
it.effect.each([
  { protocol: 3, launcherHome: "service spelling" },
  { protocol: 3, launcherHome: "symlink to the service home" },
])(
  "waits for a protocol-$protocol launcher to commit, then moves owned launchers using a $launcherHome",
  ({ protocol, launcherHome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trial-" });
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
      const installed = path.join(root, ".local/bin/t3");
      const recordedLauncher = path.join(root, "custom/bin/t3");
      for (const version of ["1.0.0", "1.1.0"]) {
        const file = exe(version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      }
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), installed);
      yield* fs.makeDirectory(path.dirname(recordedLauncher), { recursive: true });
      const alias = path.join(root, "t3-home");
      yield* fs.symlink(baseDir, alias);
      const launcherTarget =
        launcherHome === "service spelling"
          ? exe("1.0.0")
          : path.join(alias, "runtime/versions/1.0.0/t3");
      yield* fs.writeFileString(recordedLauncher, posixLauncherScript(launcherTarget), {
        mode: 0o755,
      });
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${recordedLauncher}\n`);

      const pending = {
        id: "update-1",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending" as const,
        ...(protocol === SERVICE_LAUNCHER_PROTOCOL ? { phase: "trial-ready" } : {}),
      };
      const host = new FakeLauncherProcess({ protocol, childVersion: "1.1.0", update: pending });
      host.env["HOME"] = root;
      // The launcher reloads the user manager after commit, so oomd's watch must already be mirrored.
      const bin = path.join(root, "bin");
      const calls = path.join(root, "systemctl-calls");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        path.join(bin, "systemctl"),
        [
          "#!/bin/sh",
          `echo "$*" >>'${calls}'`,
          'case "$*" in',
          "  *ControlGroup*) echo /user.slice/user-1000.slice/user@1000.service ;;",
          "  *ManagedOOMMemoryPressureLimit*) echo 0 ;;",
          "  *ManagedOOMMemoryPressure\\ *) echo kill ;;",
          "esac",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
      host.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const sentPrepared = yield* Deferred.make<void>();
      const send = host.send;
      host.send = (message, callback) => {
        Deferred.doneUnsafe(sentPrepared, Effect.void);
        return send(message, callback);
      };
      const client = yield* makeClient(host, "1.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const prepared = yield* Effect.forkChild(client.prepareTrial({ baseDir }), {
        startImmediately: true,
      });
      yield* Deferred.await(sentPrepared);
      // Nothing runs systemctl after "prepared", so the log is what ran before it.
      expect(yield* fs.readFileString(calls)).toContain(
        "--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill",
      );
      expect(host.sent).toEqual([{ type: "prepared", updateId: "update-1" }]);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));

      const committed = {
        id: pending.id,
        fromVersion: pending.fromVersion,
        targetVersion: pending.targetVersion,
        status: "committed" as const,
      };
      host.emit({ type: "committed", updateId: committed.id });
      expect(yield* Fiber.join(prepared)).toEqual(committed);
      assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("1.1.0")));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* spawner.string(ChildProcess.make(recordedLauncher, ["--version"]));
      expect(version.trim()).toBe("1.1.0");

      // A later start replays the stored outcome; user pins made since then stay put.
      yield* fs.remove(installed);
      yield* fs.symlink(exe("1.0.0"), installed);
      const restarted = new FakeLauncherProcess({
        protocol,
        childVersion: "1.1.0",
        update: committed,
      });
      restarted.env["HOME"] = root;
      const restartedClient = yield* makeClient(restarted, "1.1.0");
      expect(yield* restartedClient.prepareTrial({ baseDir })).toEqual(committed);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("returns the launcher-generated ID only after update acceptance", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({
      type: "update-accepted",
      updateId: "launcher-id",
    });
    expect(yield* Fiber.join(requested)).toBe("launcher-id");
  }),
);

it.effect("tells the launcher a trial is still migrating, and only then", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: packageJson.version,
      update: {
        id: "update-id",
        fromVersion: "1.0.0",
        targetVersion: packageJson.version,
        dbPath: "/tmp/state.sqlite",
        status: "pending",
        // JONES: the launcher starts a trial child only once its pending update is trial-ready.
        phase: "trial-ready",
      },
    });
    const progress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Layer.build(ServiceLauncherClient.layerReportTrialMigrations).pipe(
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
      Effect.provideService(HostProcess.Environment, host.env),
    );
    yield* TestClock.adjust("1 minute");
    expect(host.sent).toEqual([]);
    yield* Ref.set(progress.current, { current: 1, total: 2, long: true });
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toEqual([
      { type: "migrating", updateId: "update-id" },
      { type: "migrating", updateId: "update-id" },
    ]);
    yield* Ref.set(progress.current, null);
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toHaveLength(2);
  }).pipe(Effect.provide(DatabaseMigrationProgress.layer)),
);

it.effect("preserves a launcher rejection as a distinct error", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({ type: "update-rejected", reason: "requires local update" });
    expect(yield* Fiber.join(requested).pipe(Effect.flip)).toMatchObject({
      _tag: "ServiceLauncherRejectedError",
      targetVersion: "1.1.0",
      reason: "requires local update",
    });
  }),
);

it.effect.each(["explicit rejection", "timeout"] as const)(
  "distinguishes a legacy launcher %s by exact request identity",
  (outcome) =>
    Effect.gen(function* () {
      const host = new FakeLauncherProcess({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        childVersion: "1.0.0",
        qualifiedUpdatesProtocol: 1,
        startupGateProtocol: 1,
        updateOperationsProtocol: 1,
      });
      const operationId = "11111111-1111-4111-8111-111111111111";
      const other = "22222222-2222-4222-8222-222222222222";
      const client = yield* makeClient(host, "1.0.0");
      const request = yield* client
        .requestUpdate({
          operationId,
          targetVersion: "1.1.0",
          stagedHandle: other,
          dbPath: "/tmp/state.sqlite",
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => host.sentSignal.promise);
      expect(client.qualifiedOutcomes).toBe(false);
      host.emit({ type: "update-rejected", operationId: other, reason: "unrelated refusal" });
      host.emit({ type: "update-rejected", reason: "unbound refusal" });
      if (outcome === "explicit rejection") {
        host.emit({ type: "update-rejected", operationId, reason: "declined before acceptance" });
        expect(yield* Fiber.join(request).pipe(Effect.flip)).toMatchObject({
          _tag: "ServiceLauncherRejectedError",
          operationId,
          reason: "declined before acceptance",
        });
      } else {
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(request).pipe(Effect.flip)).toMatchObject({
          _tag: "ServiceLauncherClientError",
          operation: "timeout",
        });
      }
    }),
);

it.effect("withdraws an obsolete follower install before sending launcher IPC", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const publicationGate = yield* Semaphore.make(1);
    const reason = "The laptop reported a different build before automatic installation.";
    const error = yield* client
      .requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" })
      .pipe(
        Effect.provideService(FollowerLauncherAdmission, {
          publicationGate,
          check: Effect.succeed(reason),
        }),
        Effect.flip,
      );
    expect(error).toMatchObject({ _tag: "ServiceLauncherRejectedError", reason });
    expect(error).not.toHaveProperty("operationId");
    expect(findActivationWithdrawal(error)?.message).toBe(reason);
    expect(host.sent).toEqual([]);
  }),
);

it.effect("stops the server when the launcher asks over IPC", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const stopped = yield* Effect.forkChild(
      ServiceLauncherClient.awaitServiceLauncherStop({ currentVersion: "1.0.0" }).pipe(
        Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
        Effect.provideService(HostProcess.Environment, host.env),
      ),
      { startImmediately: true },
    );
    host.emit({ type: "stop" });
    yield* Fiber.join(stopped);
  }),
);

it.effect("ignores launcher context inherited without an IPC channel", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(
      { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" },
      false,
    );
    const client = yield* makeClient(host, "1.1.0");
    const error = yield* client
      .requestUpdate({ targetVersion: "1.2.0", dbPath: "/tmp/state.sqlite" })
      .pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "ServiceLauncherClientError", operation: "unmanaged" });
    expect(host.sent).toEqual([]);
  }),
);

it.layer(NodeServices.layer)("self-update launchers", (it) => {
  it.effect(
    "updates custom install and PATH launchers, including versions older than fromVersion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
        const baseDir = path.join(root, ".t3");
        const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        const installed = path.join(root, "custom/bin/t3");
        const onPath = path.join(root, "bin/t3");
        for (const file of [exe("1.0.0"), exe("1.5.0"), exe("2.0.0")]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(installed, posixLauncherScript(exe("1.5.0")), { mode: 0o755 });
        yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
        yield* fs.symlink(exe("1.0.0"), onPath);

        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: root,
            T3CODE_INSTALL_BIN_DIR: path.dirname(installed),
            PATH: path.dirname(onPath),
          }),
        );

        // The script is rewritten and the legacy symlink becomes one.
        assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("2.0.0")));
        assert.equal(yield* fs.readFileString(onPath), posixLauncherScript(exe("2.0.0")));
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("moves a recorded Windows shim when the service home is a junction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const alias = path.join(root, "alias");
      const exe = (dir: string, version: string) =>
        path.join(dir, "runtime", "versions", version, "t3.exe");
      for (const version of ["1.0.0", "2.0.0"]) {
        const file = exe(home, version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* Effect.promise(() => NodeFSP.symlink(home, alias, "junction"));
      const shim = path.join(root, "t3.cmd");
      yield* fs.writeFileString(path.join(home, "runtime", "launchers"), `${shim}\r\n`);
      for (const baseDir of [home, alias]) {
        yield* fs.writeFileString(shim, `@echo off\r\n"${exe(home, "1.0.0")}" %*`);
        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
        const target = generatedWindowsShimTarget(yield* fs.readFileString(shim));
        assert.isDefined(target);
        assert.equal(path.basename(path.dirname(target)), "2.0.0");
      }
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  // regression: #45698 an update from the app left the Windows t3.cmd shim on the old runtime
  it.effect("moves the Windows t3.cmd shim the installer wrote to the new runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3.exe");
      const shim = path.join(root, ".local/bin/t3.cmd");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, `@echo off\r\n"${exe("1.0.0")}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${shim}\n`);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          USERPROFILE: root,
          T3CODE_INSTALL_BIN_DIR: path.dirname(shim),
          PATH: path.dirname(shim),
        }),
      );

      assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${exe("2.0.0")}" %*`);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("leaves unowned install files and PATH symlinks untouched after self-update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".t3");
      const installed = path.join(root, ".local/bin/t3");
      const onPath = path.join(root, "bin/t3");
      const foreign = path.join(root, "other-home/runtime/versions/1.0.0/t3");
      const target = path.join(baseDir, "runtime/versions/2.0.0/t3");
      for (const file of [installed, foreign, target]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "user-owned file");
      }
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.symlink(foreign, onPath);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: path.dirname(onPath),
        }),
      );

      assert.equal(yield* fs.readFileString(installed), "user-owned file");
      assert.equal(yield* fs.readLink(onPath), foreign);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.effect("establishes the qualified outcome only after exact grant and durable reservation", () =>
  Effect.gen(function* () {
    const fixture = qualifiedFixture(4, 1);
    const client = yield* fixture.make();
    expect(client.requiresQualifiedTrialGate).toBe(true);
    yield* client.prepareTrial({ baseDir: fixture.receipt.home }).pipe(Effect.flip);
    expect(fixture.host.sent).toEqual([]);
    const prepared = yield* Effect.forkChild(client.prepareQualifiedTrial(fixture.witness), {
      startImmediately: true,
    });
    yield* Effect.promise(() => fixture.host.sentSignal.promise);
    expect(fixture.host.sent).toEqual([
      {
        type: "prepared",
        updateId: fixture.pending.id,
        startupGateProtocol: 1,
        qualified: fixture.receipt,
      },
    ]);
    expect(fixture.events).toEqual(["receipt", "unreserved"]);
    expect(client.qualifiedStartupOutcome).toBeUndefined();
    fixture.host.emit({
      type: "committed",
      updateId: fixture.pending.id,
      startupGateProtocol: 1,
      qualified: { ...fixture.receipt, generation: fixture.pending.id },
    });
    const outcome = yield* Fiber.join(prepared);
    expect(fixture.events).toEqual(["receipt", "unreserved", "reserved"]);
    expect(client.qualifiedStartupOutcome).toEqual(outcome);
    expect(yield* client.prepareTrial({ baseDir: fixture.receipt.home })).toEqual(outcome);
    expect((yield* client.prepareQualifiedTrial(fixture.witness).pipe(Effect.flip)).operation).toBe(
      "qualified-replay",
    );
    expect(fixture.host.sent).toHaveLength(1);
    expect(fixture.host.listenerCount()).toBe(0);
  }),
);
