/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import { PREPARED_TIMEOUT_MS, stateDirOwned } from "./serviceLauncher.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- observes the children the launcher spawns with Node built-ins.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import packageJson from "../package.json" with { type: "json" };

import {
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "./cloud/bootService.ts";
import {
  configuredDatabasePathForBaseDir,
  countExtents,
  databaseBackupBlocker,
  Launcher,
  main,
  readServiceEnvironment,
  readServiceState,
  registerServiceTask,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherContext,
  decodeServiceLauncherChildMessage,
  decodeServiceLauncherParentMessage,
  LEGACY_SERVICE_LAUNCHER_PROTOCOL,
  decodeServiceState,
  isExactServiceVersion,
  decodeServiceUnit,
  disabledServiceTask,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STOP_MARKER_FILE,
  SERVICE_RESTART_PENDING_FILE,
} from "./cloud/serviceProtocol.ts";
import {
  initializeNativeStoreAuthority,
  readNativeStoreAuthorityState,
} from "./environment/nativeStoreAuthorityPersistence.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
}));

// Both hooks also apply to renaming the path away: discarding a backup unpublishes it first.
const failRm = vi.hoisted(() => ({ path: undefined as string | undefined }));

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return path === failRm.path
      ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      : actual.rm(path, options);
  };
  const rename: typeof actual.rename = async (from, to) => {
    if (from === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return from === failRm.path
      ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      : actual.rename(from, to);
  };
  return { ...actual, rm, rename };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnedChildren.push(child);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, "");
    yield* fileSystem.truncate(filePath, size);
  });

it("adds bounded settlement messages without changing the older launcher protocol", () => {
  assert.equal(SERVICE_LAUNCHER_PROTOCOL, 4);
  assert.equal(LEGACY_SERVICE_LAUNCHER_PROTOCOL, 3);
  const identity = {
    operationId: "12345678-1234-4234-8234-123456789abc",
    requestId: "22345678-1234-4234-8234-123456789abc",
  };
  for (const type of ["reconcile-failed-update", "record-retired-operation"] as const) {
    const message = {
      type,
      ...identity,
      ...(type === "record-retired-operation" ? { retiredLocation: "retired/old" } : {}),
    };
    assert.deepEqual<unknown>(decodeServiceLauncherChildMessage(message), message);
    for (const change of [
      { operationId: "../other" },
      { requestId: "" },
      { requestId: 1 },
      { requestId: null },
    ])
      assert.isUndefined(decodeServiceLauncherChildMessage({ ...message, ...change }));
    if (type === "record-retired-operation")
      for (const retiredLocation of [undefined, "", "x".repeat(1025)])
        assert.isUndefined(decodeServiceLauncherChildMessage({ ...message, retiredLocation }));
  }
  for (const reason of [
    "not-failed",
    "not-found",
    "insufficient-evidence",
    "restore-pending",
    "active-changed",
    "trial-evidence-present",
    "retired-evidence-mismatch",
    "settlement-write-failed",
  ]) {
    const message = { type: "update-reconciled", ...identity, result: "refused", reason };
    assert.deepEqual<unknown>(decodeServiceLauncherParentMessage(message), message);
  }
  for (const result of ["settled", "already-settled"]) {
    const message = { type: "update-reconciled", ...identity, result };
    assert.deepEqual<unknown>(decodeServiceLauncherParentMessage(message), message);
    assert.isUndefined(decodeServiceLauncherParentMessage({ ...message, reason: "not-found" }));
  }
  for (const change of [
    { result: "unknown" },
    { result: "refused" },
    { result: "refused", reason: "capability-unsupported" },
    { result: "refused", reason: ["not-found"] },
    { result: "settled", requestId: "bad" },
  ])
    assert.isUndefined(
      decodeServiceLauncherParentMessage({ type: "update-reconciled", ...identity, ...change }),
    );
  for (const message of [
    { type: "request-update", targetVersion: "1.1.0", dbPath: "/synthetic/statev2.sqlite" },
    { type: "prepared", updateId: "older-child-id" },
    { type: "reconcile-update", operationId: identity.operationId, queryId: 1 },
  ])
    assert.deepEqual<unknown>(decodeServiceLauncherChildMessage(message), message);
});

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "0.0.31",
      update: {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.32",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
        phase: "trial-ready",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-3",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        status: "pending",
        phase: "trial-ready",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-2",
        fromVersion: "1.0.0",
        targetVersion: "0.9.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
        phase: "trial-ready",
      },
    }),
  );
});

const unitPlan = (root: string, version: string) => ({
  program: [`${root}/runtime/versions/${version}/t3`, "__service-launcher"],
  baseDir: root,
  logPath: `${root}/logs/boot-service.log`,
  unitPath: `${root}/unit/t3code.service`,
});

const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "t3");
    yield* fs.makeDirectory(versionDir, { recursive: true, mode: 0o755 });
    yield* fs.writeFileString(entryPath, `#!${process.execPath}\n${childSource}`);
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
      { mode: 0o600 },
    );
    return entryPath;
  });

// These fixtures bind real launcher receipts, whose home path must be canonical.
const runLauncher = async (root: string, path: Path.Path) => {
  // The production launcher verifies directory custody before retracting a receipt.
  const runtimeDir = path.join(root, "runtime");
  await NodeFSP.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await NodeFSP.chmod(runtimeDir, 0o700);
  vi.stubEnv("T3CODE_HOME", root);
  try {
    await main();
  } finally {
    vi.unstubAllEnvs();
  }
};

const HANDOFF_DELAY_MS = 2_000;
const DATABASE_LOCK_POLL_MS = 100;
const DATABASE_LOCK_WAIT_MS = 5_000;

const useAcceleratedTimers = (options: { readonly includeIntervals?: boolean } = {}) =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.useFakeTimers({
          toFake: [
            "setTimeout",
            "clearTimeout",
            "performance",
            ...(options.includeIntervals ? (["setInterval", "clearInterval"] as const) : []),
          ],
        }),
      ),
      () => Effect.sync(() => vi.useRealTimers()),
    );
    const fakeSetTimeout = globalThis.setTimeout;
    const counts = new Map<number, number>();
    const waiters = new Map<number, Array<() => void>>();
    const armWaiter = (delayMs: number) => {
      const deferred = Promise.withResolvers<void>();
      const list = waiters.get(delayMs) ?? [];
      list.push(deferred.resolve);
      waiters.set(delayMs, list);
      return deferred.promise;
    };
    const countFor = (delayMs: number) => counts.get(delayMs) ?? 0;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(globalThis, "setTimeout").mockImplementation(((
          ...args: Parameters<typeof setTimeout>
        ) => {
          const delay = typeof args[1] === "number" ? args[1] : undefined;
          // oxlint-disable-next-line effecttsgo/global-timers -- hands the launcher's own call to the fake clock.
          const result = fakeSetTimeout(...args);
          if (delay !== undefined) {
            counts.set(delay, (counts.get(delay) ?? 0) + 1);
            const list = waiters.get(delay);
            if (list && list.length > 0) {
              waiters.delete(delay);
              for (const resolve of list) resolve();
            }
          }
          return result;
        }) as typeof setTimeout),
      ),
      (installed) => Effect.sync(() => installed.mockRestore()),
    );
    return { armWaiter, countFor };
  });

// A stop before the launcher acquires its lease cancels recovery. A child spawn
// proves recovery has started, and stop then drains that transition before returning.
async function stopAfterChildStarts(
  createLauncher: (onChildSpawn: (child: NodeChildProcess.ChildProcess) => void) => Launcher,
) {
  const started = Promise.withResolvers<void>();
  const launcher = createLauncher((child) => child.once("spawn", started.resolve));
  const running = launcher.run();
  try {
    await Promise.race([started.promise, running]);
  } finally {
    await launcher.stop("SIGTERM");
    await running;
  }
}

const fakeServiceUnit = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  version: string,
  render = renderBootServiceUnit,
) =>
  Effect.gen(function* () {
    const plan = unitPlan(root, version);
    yield* fs.makeDirectory(path.dirname(plan.unitPath), { recursive: true });
    const contents = render(plan);
    yield* fs.writeFileString(plan.unitPath, contents);
    const unit = {
      path: plan.unitPath,
      reloads: 0,
      loadedContents: contents,
      failReload: false,
      reload: async () => {
        unit.reloads += 1;
        if (unit.failReload) throw new Error("daemon-reload failed");
        unit.loadedContents = await NodeFSP.readFile(unit.path, "utf8");
      },
    };
    return unit;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect.each([
    "startup",
    "log write fails",
    "home probe error",
    "database probe error",
    "pending update",
    "update handoff",
    "trial exit",
    "failed trial start",
    "stop",
  ] as const)("waits for disk recovery during %s without losing the update lifecycle", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-disk-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      let backupPath = path.join(root, "runtime", "db-backup", "disk-update");
      const pending = {
        id: "disk-update",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
        status: "pending" as const,
        phase: "accepted" as const,
      };
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const fs = require("node:fs");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  if (context.childVersion !== context.update.targetVersion) throw new Error("wrong trial version");
  if (fs.readFileSync(${JSON.stringify(path.dirname(backupPath))} + "/" + context.update.id + "/database", "utf8") !== "before trial") {
    throw new Error("missing original backup");
  }
  if (${JSON.stringify(scenario)} === "trial exit") {
    fs.writeFileSync(context.update.dbPath, "migrated");
    process.on("message", () => process.exit(1));
    process.send("migrated");
  } else {
    process.send({ type: "prepared", updateId: context.update.id });
    process.on("message", (message) => {
      if (message.type === "committed") process.send("ready");
    });
  }
} else if (${JSON.stringify(scenario)} === "update handoff" && context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("exiting");
    if (message === "exit") process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
} else {
  process.send("ready");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...([
            "startup",
            "log write fails",
            "home probe error",
            "database probe error",
            "update handoff",
            "stop",
          ].includes(scenario)
            ? {}
            : { update: pending }),
        }),
      );
      let low = [
        "startup",
        "log write fails",
        "home probe error",
        "database probe error",
        "pending update",
        "stop",
      ].includes(scenario);
      let recovered = false;
      const blocked = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const probing = Promise.withResolvers<void>();
      const capacityResult = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
        }),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      let spawnCount = 0;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { readFreeBytes: () => Promise.resolve(1024 ** 4) },
          readStartFreeBytes: async (directory) => {
            if (scenario === "stop" && directory === root) {
              probing.resolve();
              await capacityResult.promise;
            }
            if (
              (scenario === "home probe error" && directory === root) ||
              (scenario === "database probe error" && directory === path.dirname(databasePath))
            ) {
              throw new Error("statfs unavailable");
            }
            if (scenario === "failed trial start" && !recovered && NodeFS.existsSync(backupPath)) {
              low = true;
            }
            return low ? 0 : 1024 ** 4;
          },
          writeLog: (line) => {
            if (line.includes("Waiting for free space")) {
              blocked.resolve();
              if (scenario === "log write fails") {
                throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
              }
            }
          },
          onChildSpawn: (child) => {
            spawnCount += 1;
            child.on("message", (message) => {
              if (message === "ready") ready.resolve();
              if (message === "migrated" || message === "exiting") {
                low = true;
                child.send("exit");
              }
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      if (scenario === "stop") {
        yield* Effect.promise(() => probing.promise);
        const stopping = launcher.stop("SIGTERM");
        capacityResult.resolve();
        yield* Effect.promise(() => stopping);
        yield* Effect.promise(() => running);
        assert.equal(spawnCount, 0);
        assert.equal(vi.getTimerCount(), 0);
        return;
      }
      yield* Effect.promise(() => Promise.race([blocked.promise, ready.promise, running]));
      assert.equal(spawnCount, ["trial exit", "update handoff"].includes(scenario) ? 1 : 0);
      if (scenario === "update handoff") {
        const state = yield* Effect.promise(() => readServiceState(statePath));
        backupPath = path.join(root, "runtime", "db-backup", state.update!.id);
      }
      assert.equal(
        yield* fs.exists(backupPath),
        scenario === "trial exit" || scenario === "failed trial start",
      );
      if (scenario === "trial exit")
        assert.equal(yield* fs.readFileString(databasePath), "migrated");
      if (scenario === "failed trial start") {
        yield* fs.remove(path.join(root, "runtime", "versions", "1.1.0"), { recursive: true });
      }
      low = false;
      recovered = true;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() => Promise.race([ready.promise, running]));
      // The committed reply can reach the child before terminal backup cleanup finishes.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(
        state.activeVersion,
        ["pending update", "update handoff"].includes(scenario) ? "1.1.0" : "1.0.0",
      );
      assert.equal(
        state.update?.status,
        {
          startup: undefined,
          "log write fails": undefined,
          "home probe error": undefined,
          "database probe error": undefined,
          "pending update": "committed",
          "update handoff": "committed",
          "trial exit": "rolled-back",
          "failed trial start": "failed",
        }[scenario],
      );
      assert.equal(yield* fs.readFileString(databasePath), "before trial");
      assert.isFalse(yield* fs.exists(backupPath));
      assert.equal(
        yield* fs.exists(`${backupPath}.retained`),
        scenario === "trial exit" || scenario === "failed trial start",
      );
    }),
  );

  it.effect(
    "loads optional service.env literally without changing inherited or managed variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-env-" });
        const inherited = Object.freeze({
          PATH: "inherited-path",
          T3CODE_HOME: root,
          T3_BOOT_SERVICE_UNIT: "managed-unit",
          T3_SERVICE_LAUNCHER_CONTEXT: "managed-context",
          T3CODE_PORT: "ambient",
        });
        assert.deepEqual(
          yield* Effect.promise(() => readServiceEnvironment(root, inherited)),
          inherited,
        );
        yield* fs.writeFileString(
          path.join(root, SERVICE_ENV_FILE),
          [
            "# service configuration",
            "export T3CODE_PORT=1234 # inline comment",
            'T3CODE_TOKEN="literal $HOME ${USER} $(whoami) # token"',
            'MULTILINE="first\nsecond"',
            "EMPTY=",
            "PATH=/bad",
            "Path=/bad",
            "T3CODE_HOME=/bad",
            "t3code_home=/bad",
            "T3_BOOT_SERVICE_UNIT=bad",
            "t3_boot_service_unit=bad",
            "T3_SERVICE_LAUNCHER_CONTEXT=bad",
            "t3_service_launcher_context=bad",
          ].join("\n"),
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceEnvironment(root, inherited)), {
          ...inherited,
          T3CODE_PORT: "1234",
          T3CODE_TOKEN: "literal $HOME ${USER} $(whoami) # token",
          MULTILINE: "first\nsecond",
          EMPTY: "",
        });
      }),
  );

  it.effect("registers its task again without enabling one the CLI disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-task-" });
      const unitPath = path.join(root, "t3code-task.xml");
      const unit = renderBootServiceTask(unitPlan(root, "1.1.0"), {
        userId: "PC\\theo",
        homeDir: "C:\\Users\\theo",
        conhostPath: "conhost.exe",
      });
      yield* fs.writeFileString(unitPath, unit);
      // Task Scheduler's copy: `t3 doctor` disabled it to keep the service stopped.
      let task = disabledServiceTask(unit.replace("1.1.0", "1.0.0"));
      const schtasks = async (...args: ReadonlyArray<string>) => {
        if (args[0] === "/Create") task = decodeServiceUnit(await NodeFSP.readFile(args[2] ?? ""));
        return { stdout: task };
      };

      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, disabledServiceTask(unit));
      assert.deepEqual(yield* fs.readDirectory(root), ["t3code-task.xml"]);

      task = unit.replace("1.1.0", "1.0.0");
      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, unit);
    }),
  );

  it.effect("finds its unit through the manager's environment, not service.env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-unit-" }),
      );
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const render = (version: string) =>
        renderBootServicePlist(unitPlan(root, version), { homeDir: home, environmentPath: "" });
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(unitPath, render("1.0.0"));
      // The server may run with another HOME; the launch agent still lives in the manager's.
      yield* fs.writeFileString(path.join(root, SERVICE_ENV_FILE), "HOME=/elsewhere\n");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      // JONES: a launch agent now runs upstream's fixed launcher copy, not a versioned runtime.
      assert.equal(
        yield* fs.readFileString(unitPath),
        renderBootServicePlist(
          {
            ...unitPlan(root, "1.1.0"),
            program: [`${root}/runtime/service-launcher/t3`, "__service-launcher"],
          },
          { homeDir: home, environmentPath: "" },
        ),
      );
    }),
  );

  it.effect(
    "repoints the systemd unit the manager loads when environment.d moves XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-xdg-" }),
        );
        const home = path.join(root, "home");
        const managerUnitDir = path.join(home, ".config", "systemd", "user");
        const unitPath = path.join(managerUnitDir, "t3code.service");
        const render = (version: string) =>
          renderBootServiceUnit({ ...unitPlan(root, version), unitPath });
        yield* fs.makeDirectory(managerUnitDir, { recursive: true });
        yield* fs.writeFileString(unitPath, render("1.0.0"));
        // Fake manager: busctl reports the unit search path, systemctl reloads.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const unitPathJson = JSON.stringify({
          type: "as",
          data: [`${managerUnitDir}.control`, managerUnitDir, "/usr/lib/systemd/user"],
        });
        yield* fs.writeFileString(
          path.join(bin, "busctl"),
          `#!/bin/sh\nprintf '%s\\n' '${unitPathJson}'\n`,
        );
        yield* fs.writeFileString(
          path.join(bin, "systemctl"),
          `#!/bin/sh\n[ "$*" = "--user daemon-reload" ] && echo reload >> '${path.join(root, "reloads")}'\n`,
        );
        yield* fs.chmod(path.join(bin, "busctl"), 0o755);
        yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "process.exit(0);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(path.join(root, "runtime", "service-state.json"), {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        vi.stubEnv("PATH", bin);
        vi.stubEnv("HOME", home);
        // environment.d changes what services inherit, not where the manager reads units.
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "service-config"));
        vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.service");

        yield* Effect.promise(() =>
          expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
        );

        assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
        assert.equal(yield* fs.readFileString(path.join(root, "reloads")), "reload\n");
      }),
  );

  it.effect("keeps the service manager's append log bounded when it starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-log-" }),
      );
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const plan = unitPlan(root, "1.0.0");
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(plan, { homeDir: home, environmentPath: "" }),
      );
      const oversized = 64 * 1024 * 1024;
      yield* fs.makeDirectory(path.dirname(plan.logPath), { recursive: true });
      yield* fs.writeFileString(plan.logPath, "");
      yield* fs.truncate(plan.logPath, oversized);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      const { size } = yield* fs.stat(plan.logPath);
      expect(Number(size)).toBeLessThanOrEqual(10 * 1024 * 1024);
      const archive = yield* fs.stat(`${plan.logPath}.1`);
      expect(Number(archive.size)).toBe(10 * 1024 * 1024);
    }),
  );

  it.effect("adopts a legacy install record without rewriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-migrate-" }),
      );
      const statePath = path.join(root, "runtime", "service-state.json");
      const activeVersion = "0.0.43-nightly.20260919.1962+build.1";
      const versionDir = path.join(root, "runtime", "versions", activeVersion);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacyContents = `{ "protocol": 2, "activeVersion": "${activeVersion}" }`;
      yield* fs.writeFileString(statePath, legacyContents);
      const restartPending = path.join(root, "runtime", ".restart-pending");
      yield* fs.writeFileString(restartPending, `${activeVersion}\n`);

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
      assert.isFalse(yield* fs.exists(restartPending));
      assert.equal(yield* fs.readFileString(statePath), legacyContents);
    }),
  );

  it.effect("starts the runtime in a T3 home whose name ends in a space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" }),
      );
      const root = path.join(parent, "T3 data ");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }),
      );

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
    }),
  );

  it.effect("starts the installed runtime when the service state file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-no-state-" }),
      );
      const versionDir = (version: string) => path.join(root, "runtime", "versions", version);
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          versionDir(version),
          `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
        );
      }
      // The launch agent runs the fixed launcher copy; 1.1.0 is only staged.
      const plistPath = path.join(root, "Library", "LaunchAgents", "t3code.plist");
      yield* fs.makeDirectory(path.dirname(plistPath), { recursive: true });
      yield* fs.writeFileString(
        plistPath,
        renderBootServicePlist(
          {
            ...unitPlan(root, "1.0.0"),
            program: [`${root}/runtime/service-launcher/t3`, "__service-launcher"],
          },
          { homeDir: root, environmentPath: "/usr/bin" },
        ),
      );
      yield* fs.makeDirectory(path.join(root, "runtime", "service-launcher"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-launcher", ".install-complete"),
        "1.0.0\n",
      );
      vi.stubEnv("HOME", root);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir("1.0.0"), "started")));
      assert.isFalse(yield* fs.exists(path.join(versionDir("1.1.0"), "started")));
      assert.deepEqual(
        yield* Effect.promise(() =>
          readServiceState(path.join(root, "runtime", "service-state.json")),
        ),
        { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" },
      );
      assert.isFalse(
        yield* fs.exists(path.join(root, "runtime", "jones-launcher-capability.json")),
      );
    }),
  );

  it.effect.each([
    { unit: "the same home", selected: "1.0.0" },
    { unit: "another home", selected: "2.0.0" },
  ])("recovers missing state with a unit for $unit", ({ unit, selected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-no-state-unit-" }),
      );
      const home = path.join(root, "manager");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const unitBase = unit === "the same home" ? root : path.join(root, "other");
      yield* fs.makeDirectory(unitBase, { recursive: true });
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(unitPlan(unitBase, "1.0.0"), { homeDir: home, environmentPath: "" }),
      );
      for (const version of ["1.0.0", "2.0.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "process.exit(0);\n",
        );
      }
      const uninstalled = path.join(root, "uninstalled", "3.0.0");
      yield* writeFakeRuntime(fs, path, uninstalled, "process.exit(1);\n");
      yield* fs.symlink(uninstalled, path.join(root, "runtime", "versions", "3.0.0"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.deepEqual(
        yield* Effect.promise(() =>
          readServiceState(path.join(root, "runtime", "service-state.json")),
        ),
        { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: selected },
      );
    }),
  );

  it.effect.each([
    { version: "2.0.0-preview.20261130.1", evidence: undefined },
    { version: "2.0.0", evidence: "versions/2.0.0/.jones-runtime-receipt.json" },
    { version: "2.0.0", evidence: "staged-updates/retained.json" },
    { version: "2.0.0", evidence: "db-backup/interrupted/.restore-pending" },
  ])("holds missing state with cached $version and evidence $evidence", ({ version, evidence }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-recovery-hold-" }),
      );
      const runtime = path.join(root, "runtime");
      for (const candidate of ["1.0.0", version]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(runtime, "versions", candidate),
          "process.exit(0);\n",
        );
      }
      const evidencePath = evidence === undefined ? undefined : path.join(runtime, evidence);
      if (evidencePath !== undefined) {
        yield* fs.makeDirectory(path.dirname(evidencePath), { recursive: true });
        yield* fs.writeFileString(evidencePath, "retained evidence\n");
      }
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", undefined);
      const childCount = spawnedChildren.length;

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow(
          "Service state is missing and retained runtime or recovery evidence requires reconciliation.",
        ),
      );

      assert.equal(spawnedChildren.length, childCount);
      assert.isFalse(yield* fs.exists(path.join(runtime, "service-state.json")));
      if (evidencePath !== undefined)
        assert.equal(yield* fs.readFileString(evidencePath), "retained evidence\n");
    }),
  );

  it.effect("refuses non-install legacy documents without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-reject-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacy = { protocol: 2, activeVersion: "1.0.0" };
      for (const contents of [
        JSON.stringify({
          ...legacy,
          update: {
            id: "u",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
            phase: "accepted" as const,
          },
        }),
        JSON.stringify({ ...legacy, update: null }),
        JSON.stringify({ ...legacy, extra: true }),
        JSON.stringify({ ...legacy, protocol: 1 }),
        JSON.stringify({ ...legacy, protocol: 5 }),
        JSON.stringify({ ...legacy, activeVersion: "latest" }),
        "{ invalid JSON",
      ]) {
        yield* fs.writeFileString(statePath, contents);
        yield* Effect.promise(() =>
          expect(runLauncher(root, path)).rejects.toThrow(
            "Service state is invalid or unsupported.",
          ),
        );
        assert.equal(yield* fs.readFileString(statePath), contents);
        assert.isFalse(yield* fs.exists(path.join(versionDir, "started")));
      }
    }),
  );

  it.effect("refuses a legacy state whose runtime is missing without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-layout-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const contents = '{ "protocol": 2, "activeVersion": "1.0.0" }';
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(statePath, contents);
      const childCount = spawnedChildren.length;

      yield* Effect.promise(() =>
        expect(runLauncher(root, path)).rejects.toThrow(
          "Selected t3@1.0.0 runtime is missing or incomplete.",
        ),
      );
      assert.equal(yield* fs.readFileString(statePath), contents);
      assert.equal(spawnedChildren.length, childCount);
    }),
  );

  describe.concurrent("isolated restart, repoint, and owner reclaim cases", () => {
    it.effect("a fresh launcher clears a restart deferred by t3 update", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-restart-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const run = () =>
          Effect.gen(function* () {
            const state = yield* Effect.promise(() => readServiceState(statePath));
            yield* Effect.promise(() =>
              stopAfterChildStarts((onChildSpawn) => new Launcher(root, state, { onChildSpawn })),
            );
          });

        yield* fs.writeFileString(restartPending, "1.0.1\n");
        yield* run();
        assert.isTrue(yield* fs.exists(restartPending));

        yield* fs.writeFileString(restartPending, "1.0.0\n");
        yield* run();
        assert.isFalse(yield* fs.exists(restartPending));
      }),
    );

    it.effect.each([
      { unitVersion: "1.0.0", replacement: "an intentional downgrade" },
      { unitVersion: "1.2.0", replacement: "another T3 home" },
    ])(
      "recovers a rolled-back update with unit $unitVersion and preserves $replacement",
      ({ unitVersion, replacement }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-service-launcher-repoint-",
          });
          const statePath = path.join(root, "runtime", "service-state.json");
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", "1.1.0"),
            "setInterval(() => {}, 1_000);\n",
          );
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.1.0",
              update: {
                id: "update-1",
                fromVersion: "1.1.0",
                targetVersion: "1.2.0",
                status: "rolled-back",
              },
            }),
          );
          const unit = yield* fakeServiceUnit(fs, path, root, unitVersion);
          const expected = renderBootServiceUnit(
            unitPlan(root, unitVersion === "1.0.0" ? "1.1.0" : unitVersion),
          );
          const readLauncherState = Effect.promise(() => readServiceState(statePath));
          const run = (state: Awaited<ReturnType<typeof readServiceState>>) =>
            Effect.promise(() =>
              stopAfterChildStarts(
                (onChildSpawn) => new Launcher(root, state, { serviceUnit: unit, onChildSpawn }),
              ),
            );

          yield* run(yield* readLauncherState);
          assert.equal(yield* fs.readFileString(unit.path), expected);
          assert.equal(unit.loadedContents, expected);

          yield* run(yield* readLauncherState);
          assert.equal(yield* fs.readFileString(unit.path), expected);
          assert.equal(unit.loadedContents, expected);

          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.1.0",
              update: {
                id: "update-2",
                fromVersion: "1.0.0",
                targetVersion: "1.1.0",
                status: "committed",
              },
            }),
          );
          const staleState = yield* readLauncherState;
          // A local install can replace the selection or service owner without stopping this launcher.
          const selectedRoot =
            replacement === "another T3 home" ? path.join(root, "other-home") : root;
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(selectedRoot, "runtime", "versions", "1.0.0"),
            "setInterval(() => {}, 1_000);\n",
          );
          const selectedStatePath = path.join(selectedRoot, "runtime", "service-state.json");
          yield* Effect.promise(() =>
            writeServiceState(selectedStatePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
            }),
          );
          const selectedUnit = renderBootServiceUnit({
            ...unitPlan(selectedRoot, "1.0.0"),
            unitPath: unit.path,
          });
          yield* fs.writeFileString(unit.path, selectedUnit);
          yield* Effect.promise(() => unit.reload());
          const oldHomeState = yield* fs.readFileString(statePath);
          const selectedState = yield* fs.readFileString(selectedStatePath);

          yield* run(staleState);
          assert.equal(yield* fs.readFileString(statePath), oldHomeState);
          assert.equal(yield* fs.readFileString(selectedStatePath), selectedState);
          assert.equal(yield* fs.readFileString(unit.path), selectedUnit, replacement);
          assert.equal(unit.loadedContents, selectedUnit, replacement);
        }),
    );

    it.effect("repoints a unit that names this T3 home through a symlink", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-alias-" });
        const alias = path.join(root, "alias");
        yield* fs.symlink(root, alias);
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const unit = yield* fakeServiceUnit(fs, path, alias, "1.0.0");
        const state = yield* Effect.promise(() => readServiceState(statePath));
        yield* Effect.promise(() =>
          stopAfterChildStarts(
            (onChildSpawn) => new Launcher(root, state, { serviceUnit: unit, onChildSpawn }),
          ),
        );

        assert.equal(
          yield* fs.readFileString(unit.path),
          renderBootServiceUnit(unitPlan(alias, "1.1.0")),
        );
      }),
    );

    it.effect("waits without exiting and restarts once the other owner releases the T3 home", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          [
            `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
            `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
            `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
            'process.send("owner");',
            "setInterval(() => {}, 1_000);",
          ].join("\n"),
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const owned = Promise.withResolvers<void>();
        let spawnCount = 0;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            stateDirOwnerPollMs: 10,
            writeLog: (line) => {
              if (line.includes("owns this T3 home")) refused.resolve();
            },
            onChildSpawn: (child) => {
              spawnCount += 1;
              child.once("message", () => owned.resolve());
            },
          },
        );
        let completed = false;
        const running = launcher.run().finally(() => {
          completed = true;
        });
        yield* Effect.promise(() => refused.promise);
        assert.isFalse(completed);
        // An idle launcher must not make an SSH launch wait for a server it is not starting.
        assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
        otherOwner.close();
        yield* Effect.promise(() => owned.promise);
        assert.isTrue(yield* Effect.promise(() => serviceLauncherIsServing(root)));
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
        assert.strictEqual(spawnCount, 2);
      }),
    );

    it.effect(
      "keeps a pending update while owned and preserves the owner's writes after interrupted backup cleanup",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-update-" });
          const statePath = path.join(root, "runtime", "service-state.json");
          const backupDir = path.join(root, "runtime", "db-backup", "update-1");
          const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
          const databasePath = path.join(root, "userdata", "statev2.sqlite");
          const startsPath = path.join(root, "starts.log");
          yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
          yield* fs.writeFileString(databasePath, "before update");
          yield* fs.writeFileString(`${databasePath}-wal`, "old WAL");
          for (const version of ["1.0.0", "1.1.0"]) {
            yield* writeFakeRuntime(
              fs,
              path,
              path.join(root, "runtime", "versions", version),
              [
                `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
                `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
                `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
                "const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);",
                `require("node:fs").appendFileSync(${JSON.stringify(startsPath)}, context.childVersion + "\\n");`,
                'if (context.update?.status === "pending") {',
                `  require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "migrated by failed trial");`,
                "  process.exit(1);",
                "}",
                'process.send("active");',
                "setInterval(() => {}, 1_000);",
              ].join("\n"),
            );
          }
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
              update: {
                id: "update-1",
                fromVersion: "1.0.0",
                targetVersion: "1.1.0",
                dbPath: databasePath,
                status: "pending",
                phase: "accepted" as const,
              },
            }),
          );
          using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
          otherOwner.exec("BEGIN EXCLUSIVE;");
          const refused = Promise.withResolvers<void>();
          const active = Promise.withResolvers<void>();
          let interruptCleanup = true;
          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
            {
              stateDirOwnerPollMs: 10,
              writeLog: (line) => {
                if (line.includes("owns this T3 home")) refused.resolve();
              },
              onChildSpawn: (child) => {
                child.on("message", (message) => {
                  if (message === "active") active.resolve();
                });
              },
              // Interrupt recursive cleanup after it has removed only the main database.
              removeBackupStaging: async (stagingDir) => {
                if (interruptCleanup) {
                  const main = path.join(stagingDir, "database");
                  if (NodeFS.existsSync(main)) {
                    await NodeFSP.rm(main);
                    throw new Error("Interrupted backup cleanup");
                  }
                }
                await NodeFSP.rm(stagingDir, { recursive: true, force: true });
              },
            },
          );
          const running = launcher.run();
          yield* Effect.promise(() => refused.promise);
          interruptCleanup = false;
          const idle = yield* Effect.promise(() => readServiceState(statePath));
          const backupPublished = yield* fs.exists(backupDir);
          const stagedWal = yield* fs.exists(path.join(`${backupDir}.staging`, "database-wal"));

          yield* fs.writeFileString(databasePath, "written by the other owner");
          yield* fs.remove(`${databasePath}-wal`);
          otherOwner.close();
          yield* Effect.promise(() => active.promise);
          yield* Effect.promise(() => launcher.stop("SIGTERM"));
          yield* Effect.promise(() => running);

          const state = yield* Effect.promise(() => readServiceState(statePath));
          assert.isFalse(backupPublished);
          assert.isTrue(stagedWal);
          assert.strictEqual(idle.activeVersion, "1.0.0");
          assert.strictEqual(idle.update?.status, "pending");
          assert.strictEqual(state.activeVersion, "1.0.0");
          assert.strictEqual(state.update?.status, "rolled-back");
          assert.strictEqual(yield* fs.readFileString(startsPath), "1.1.0\n1.0.0\n");
          assert.strictEqual(yield* fs.readFileString(databasePath), "written by the other owner");
          assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        }),
    );
  });

  it.effect("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-slow-discard-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const backupPath = path.join(root, "runtime", "db-backup", "update-1");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      // The trial gives the launcher 30 seconds to answer "prepared". A backup drop that
      // takes longer used to sit in front of that reply, so the trial exited and the
      // launcher started the new version a second time.
      const childSource = `
import { existsSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
let answered = false;
process.on("message", (message) => {
  if (message.type !== "committed" || answered) return;
  answered = true;
  process.send({ type: "confirms", backupPresent: existsSync(${JSON.stringify(backupPath)}) });
});
setTimeout(() => {
  if (!answered) process.send({ type: "confirms", backupPresent: null });
}, 5_000);
process.send({ type: "prepared", updateId: context.update.id });
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* fs.makeDirectory(backupPath, { recursive: true });
      yield* fs.writeFileString(path.join(backupPath, "database"), "before trial");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "trial-ready",
          },
        }),
      );
      const discardStarted = Promise.withResolvers<void>();
      const releaseDiscard = Promise.withResolvers<void>();
      const confirmed = Promise.withResolvers<boolean | null>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = backupPath;
          slowRm.started = () => discardStarted.resolve();
          slowRm.wait = releaseDiscard.promise;
          spawnHook.current = (child) =>
            child.on("message", (message) => {
              const confirms = message as { type?: unknown; backupPresent?: boolean | null };
              if (confirms.type === "confirms") confirmed.resolve(confirms.backupPresent ?? null);
            });
        }),
        () =>
          Effect.sync(() => {
            releaseDiscard.resolve();
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          releaseDiscard.resolve();
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      yield* Effect.promise(() => discardStarted.promise);
      assert.isTrue(yield* Effect.promise(() => confirmed.promise));
      releaseDiscard.resolve();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isFalse(yield* fs.exists(backupPath));
      assert.isFalse(yield* fs.exists(`${backupPath}.staging`));
    }),
  );

  it.effect("fails a pending update when its backup cannot be dropped while owned", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-stale-backup-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before update");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        `process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});\n`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "accepted" as const,
          },
        }),
      );
      const refused = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this T3 home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          failRm.path = path.join(root, "runtime", "db-backup", "update-1");
        }),
        () =>
          Effect.sync(() => {
            failRm.path = undefined;
          }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.promise(() => refused.promise);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.strictEqual(state.activeVersion, "1.0.0");
      assert.strictEqual(state.update?.status, "failed");
    }),
  );

  it.effect("treats the T3 home as owned while the lock or a pre-lock server holds it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-owned-" });
      const stateDir = path.join(root, "userdata");
      const recordPath = path.join(stateDir, "server-runtime.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));

      using owner = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      owner.exec("BEGIN EXCLUSIVE;");
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      owner.close();

      const record = { version: 1, pid: process.pid, port: 1, origin: "", startedAt: "" };
      yield* fs.writeFileString(recordPath, JSON.stringify(record));
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, ownerId: "lock-aware" }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      // This process started after 1970, so its PID was reused since that record.
      yield* fs.writeFileString(
        recordPath,
        JSON.stringify({ ...record, startedAt: "1970-01-01T00:00:00Z" }),
      );
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
    }),
  );

  it.effect("passes service environment to the server child with its own launcher context", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-env-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const observedPath = path.join(root, "child-environment.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        `require("node:fs").writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
  workstreamUrl: process.env.T3_WORKSTREAM_CONTROL_PLANE_URL,
  home: process.env.T3CODE_HOME,
  context: process.env.T3_SERVICE_LAUNCHER_CONTEXT,
}));
process.exit(0);
`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      // systemd EnvironmentFile values reach the launcher as process
      // environment; a stale inherited launcher context must not.
      const names = ["T3_WORKSTREAM_CONTROL_PLANE_URL", "T3_SERVICE_LAUNCHER_CONTEXT"] as const;
      const previous = names.map((name) => [name, process.env[name]] as const);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.env.T3_WORKSTREAM_CONTROL_PLANE_URL = "http://127.0.0.1:8787/";
          process.env.T3_SERVICE_LAUNCHER_CONTEXT = "stale-inherited-context";
        }),
        () =>
          Effect.sync(() => {
            for (const [name, value] of previous) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }),
      );

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          environment: { ...process.env, T3CODE_HOME: "/unrelated-inherited-home" },
        },
      );
      // The fixture child exits after recording, so the active child exit
      // ends the launcher with an error.
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const observed = JSON.parse(yield* fs.readFileString(observedPath)) as {
        readonly workstreamUrl?: string;
        readonly home?: string;
        readonly context?: string;
      };
      assert.equal(observed.home, root);
      assert.equal(observed.workstreamUrl, "http://127.0.0.1:8787/");
      assert.notEqual(observed.context, "stale-inherited-context");
      const context = decodeServiceLauncherContext(observed.context ?? "");
      assert.equal(context?.protocol, SERVICE_LAUNCHER_PROTOCOL);
      assert.equal(context?.childVersion, "1.0.0");
      assert.equal(context?.launcherVersion, packageJson.version);
    }),
  );

  const commitUpdate = (
    render = renderBootServiceUnit,
    missingUnit = false,
    legacyInstall = false,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service 100% & <test>-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const activatedPath = path.join(root, "activated");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0", render);
      if (missingUnit) yield* fs.remove(unit.path);
      const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
assert.equal(context.waitsForMigrations, true);
if (context.update?.status === "pending") {
  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
  assert.equal(state.activeVersion, "1.0.0");
  assert.equal(state.update.status, "pending");
  ${
    missingUnit
      ? `assert.equal(existsSync(${JSON.stringify(unit.path)}), false);`
      : `assert.equal(readFileSync(${JSON.stringify(unit.path)}, "utf8"), ${JSON.stringify(unit.loadedContents)});`
  }
  process.on("message", (message) => {
    if (message.type === "committed") {
      const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
      assert.equal(state.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update.status, "committed");
      writeFileSync(${JSON.stringify(activatedPath)}, message.updateId);
      process.exit(0);
    }
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      // The old CLI installs the new runtime but writes state with its own protocol.
      yield* fs.writeFileString(
        statePath,
        `${JSON.stringify(
          {
            protocol: legacyInstall ? 3 : SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { serviceUnit: unit },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => "launcher unexpectedly completed",
          (cause: unknown) => String(cause),
        ),
      );
      assert.include(failure, "Active child exited unexpectedly (0)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
      assert.equal(yield* fs.readFileString(activatedPath), state.update?.id);
      const recover = () =>
        Effect.gen(function* () {
          const recoveredState = yield* Effect.promise(() => readServiceState(statePath));
          yield* Effect.promise(() =>
            stopAfterChildStarts(
              (onChildSpawn) =>
                new Launcher(root, recoveredState, { serviceUnit: unit, onChildSpawn }),
            ),
          );
        });
      return { fs, root, unit, recover };
    });

  describe.concurrent("isolated update commit cases", () => {
    it.effect.each([
      {
        name: "systemd after a protocol-3 local upgrade",
        render: renderBootServiceUnit,
        legacyInstall: true,
      },
      {
        name: "Task Scheduler",
        legacyInstall: false,
        render: (plan: Parameters<typeof renderBootServiceTask>[0]) =>
          renderBootServiceTask(
            { ...plan, program: [`${plan.program[0]}.exe`, "__service-launcher"] },
            { userId: "PC\\theo", homeDir: "C:\\Users\\theo", conhostPath: "conhost.exe" },
          ),
      },
    ])(
      "commits and repoints $name only after the trial reports prepared",
      ({ render, legacyInstall }) =>
        Effect.gen(function* () {
          const { fs, root, unit } = yield* commitUpdate(render, false, legacyInstall);
          const expected = render(unitPlan(root, "1.1.0"));
          assert.equal(yield* fs.readFileString(unit.path), expected);
          assert.equal(unit.loadedContents, expected);
          assert.equal(unit.reloads, 1);
        }),
    );

    // regression: #17225 a remote update moves a versioned launch agent onto the fixed launcher once
    it.effect("moves a versioned launch agent onto the fixed launcher when it commits", () =>
      Effect.gen(function* () {
        const render = (plan: Parameters<typeof renderBootServicePlist>[0]) =>
          renderBootServicePlist(plan, {
            homeDir: "/Users/test & <user>",
            environmentPath: "/usr/bin:/custom/runtime/versions/1.0.0",
          });
        const { fs, root, unit, recover } = yield* commitUpdate(render);
        const expected = render({
          ...unitPlan(root, "1.1.0"),
          program: [`${root}/runtime/service-launcher/t3`, "__service-launcher"],
        });
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(
          yield* fs.readFileString(`${root}/runtime/service-launcher/t3`),
          yield* fs.readFileString(`${root}/runtime/versions/1.1.0/t3`),
        );
        assert.equal(
          yield* fs.readFileString(`${root}/runtime/service-launcher/.install-complete`),
          "1.1.0\n",
        );
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
      }),
    );

    // regression: #17225 the launch agent's program path must outlive a remote update
    it.effect("moves the launch agent's fixed launcher to the committed runtime", () =>
      Effect.gen(function* () {
        const render = (plan: Parameters<typeof renderBootServicePlist>[0]) =>
          renderBootServicePlist(
            {
              ...plan,
              program: [`${plan.baseDir}/runtime/service-launcher/t3`, "__service-launcher"],
            },
            { homeDir: "/Users/test", environmentPath: "/usr/bin" },
          );
        const { fs, root, unit } = yield* commitUpdate(render);
        assert.equal(yield* fs.readFileString(unit.path), render(unitPlan(root, "1.0.0")));
        assert.equal(
          yield* fs.readFileString(`${root}/runtime/service-launcher/t3`),
          yield* fs.readFileString(`${root}/runtime/versions/1.1.0/t3`),
        );
        assert.equal(
          yield* fs.readFileString(`${root}/runtime/service-launcher/.install-complete`),
          "1.1.0\n",
        );
      }),
    );

    it.effect(
      "keeps a durable commit through unit failure and retries a failed reload on restart",
      () =>
        Effect.gen(function* () {
          const { fs, root, unit, recover } = yield* commitUpdate(renderBootServiceUnit, true);
          assert.equal(unit.reloads, 0);
          const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
          const expected = renderBootServiceUnit(unitPlan(root, "1.1.0"));
          assert.equal(unit.loadedContents, original);
          yield* fs.writeFileString(unit.path, original);
          unit.failReload = true;
          yield* recover();
          assert.equal(yield* fs.readFileString(unit.path), expected);
          assert.equal(unit.reloads, 1);
          assert.equal(unit.loadedContents, original);

          unit.failReload = false;
          yield* recover();
          assert.equal(yield* fs.readFileString(unit.path), expected);
          assert.equal(unit.loadedContents, expected);
          assert.equal(unit.reloads, 2);
        }),
    );
  });

  // regression: #59919 a trial still migrating at the prepared deadline was rolled back
  it.effect("keeps waiting past the prepared deadline while the trial reports migrating", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-migrating-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
const updateId = context.update?.id;
if (context.update?.status === "pending") {
  process.on("message", (message) => {
    if (message === "tick") {
      process.send({ type: "migrating", updateId });
      process.send("ticked");
    }
    if (message === "finish") process.send({ type: "prepared", updateId });
    if (message.type === "committed") process.send("ready");
  });
  process.send("trial");
} else {
  process.send("rolled back");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "slow-migration",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "accepted",
          },
        }),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      // The child's reply can arrive before the launcher handles "migrating", so wait for the deadline itself.
      const fakeSetTimeout = globalThis.setTimeout;
      let armed = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(globalThis, "setTimeout").mockImplementation(((
            ...args: Parameters<typeof setTimeout>
          ) => {
            if (args[1] === PREPARED_TIMEOUT_MS) armed.resolve();
            // oxlint-disable-next-line effecttsgo/global-timers -- hands the launcher's own call to the fake clock.
            return fakeSetTimeout(...args);
          }) as typeof setTimeout),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const deadlineArmed = async () => {
        await armed.promise;
        armed = Promise.withResolvers<void>();
      };
      let trial: { send: (message: string) => boolean } | undefined;
      let next = Promise.withResolvers<string>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { readFreeBytes: () => Promise.resolve(1024 ** 4) },
          readStartFreeBytes: () => Promise.resolve(1024 ** 4),
          onChildSpawn: (child) => {
            trial ??= child;
            child.on("message", (message) => {
              if (typeof message === "string") next.resolve(message);
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      const receive = async () => {
        const message = await next.promise;
        next = Promise.withResolvers<string>();
        return message;
      };
      assert.equal(yield* Effect.promise(receive), "trial");
      yield* Effect.promise(deadlineArmed);
      for (let round = 0; round < 3; round += 1) {
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20 * 60_000));
        trial!.send("tick");
        assert.equal(yield* Effect.promise(receive), "ticked");
        yield* Effect.promise(deadlineArmed);
      }
      trial!.send("finish");
      assert.equal(yield* Effect.promise(receive), "ready");
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
    }),
  );

  it.effect("rolls back invalid trials with the startup environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const observationsPath = path.join(root, "environment-observations.jsonl");
      const envPath = path.join(root, SERVICE_ENV_FILE);
      yield* fs.writeFileString(envPath, "T3CODE_TEST_SERVICE_TOKEN=initial\n");
      vi.stubEnv("T3CODE_HOME", root);
      vi.stubEnv("T3CODE_TEST_SERVICE_TOKEN", "inherited");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
import { appendFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(observationsPath)}, JSON.stringify({
  token: process.env.T3CODE_TEST_SERVICE_TOKEN,
  update: context.update?.status ?? "active",
}) + "\\n");
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  writeFileSync(${JSON.stringify(envPath)}, "T3CODE_TEST_SERVICE_TOKEN=changed\\n");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");

      yield* fs.chmod(path.join(root, "runtime"), 0o700);
      const { armWaiter } = yield* useAcceleratedTimers();
      const handoffArmed = armWaiter(HANDOFF_DELAY_MS);
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
          environment: yield* Effect.promise(() => readServiceEnvironment(root)),
        },
      );
      const running = launcher.run().then(
        () => Promise.reject(new Error("launcher unexpectedly completed")),
        (cause: unknown) => {
          assert.instanceOf(cause, Error);
          assert.equal((cause as Error).message, "Active child exited unexpectedly (0).");
        },
      );
      yield* Effect.promise(() =>
        Promise.race([
          handoffArmed.then(() => vi.advanceTimersByTimeAsync(HANDOFF_DELAY_MS)),
          running,
        ]),
      );
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(root, "1.0.0")),
      );
      assert.equal(unit.reloads, 1);
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
      const observations = (yield* fs.readFileString(observationsPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(observations, [
        { token: "initial", update: "active" },
        { token: "initial", update: "pending" },
        { token: "initial", update: "rolled-back" },
      ]);
      assert.equal((yield* HostProcess.Environment).T3CODE_TEST_SERVICE_TOKEN, "inherited");
      assert.equal(yield* fs.readFileString(envPath), "T3CODE_TEST_SERVICE_TOKEN=changed\n");
    }),
  );

  it.effect.each([
    { prepares: true, status: "committed", activeVersion: "1.1.0" },
    { prepares: false, status: "rolled-back", activeVersion: "1.0.0" },
  ] as const)(
    "gives a trial the full prepared window (prepares: $prepares)",
    ({ prepares, status, activeVersion }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-slow-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "statev2.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status !== "pending") process.exit(0);
process.on("message", (message) => {
  if (message.type === "test-prepare") process.send({ type: "prepared", updateId: context.update.id });
  if (message.type === "committed") process.exit(0);
});
setInterval(() => {}, 1_000);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
              phase: "accepted",
            },
          }),
        );

        // Effect schedules on setImmediate, so faking only timeouts leaves it running.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const running = launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        );
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.equal(vi.getTimerCount(), 1), { timeout: 10_000 }),
        );
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(121_000));
        if (prepares) spawnedChildren.at(-1)!.send({ type: "test-prepare" });
        else yield* Effect.promise(() => vi.advanceTimersByTimeAsync(PREPARED_TIMEOUT_MS));
        yield* Effect.promise(() => running);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, activeVersion);
        assert.equal(state.update?.status, status);
        if (!prepares) {
          assert.equal(
            state.update?.status === "rolled-back" ? state.update.reason : undefined,
            "prepared-timeout",
          );
        }
      }),
  );

  describe.concurrent("isolated rollback and database restore cases", () => {
    it.effect("preserves live files when an interrupted restore lacks the main backup", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incomplete-restore-" });
        // JONES: the launcher only restores the configured userdata database.
        const dbPath = path.join(root, "userdata", "statev2.sqlite");
        const backup = path.join(root, "runtime", "db-backup", "update-1");
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* fs.makeDirectory(backup, { recursive: true });
        yield* fs.writeFileString(path.join(backup, ".restore-pending"), "");
        yield* fs.writeFileString(path.join(backup, "database-wal"), "backup WAL");
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* fs.writeFileString(dbPath, "live database");
        yield* fs.writeFileString(`${dbPath}-wal`, "live WAL");
        yield* fs.writeFileString(`${dbPath}-shm`, "live SHM");
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath,
              status: "pending",
              // JONES: only a trial-ready update has a database backup to restore.
              phase: "trial-ready" as const,
            },
          }),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        // JONES: a missing native backup fences the store before any restore is attempted.
        yield* Effect.promise(() =>
          expect(new Launcher(root, state).run()).rejects.toThrow(
            "Cannot rollback while the native database backup is missing.",
          ),
        );
        assert.equal(yield* fs.readFileString(dbPath), "live database");
        assert.equal(yield* fs.readFileString(`${dbPath}-wal`), "live WAL");
        assert.equal(yield* fs.readFileString(`${dbPath}-shm`), "live SHM");
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
      }),
    );

    it.effect("rolls back a trial that reports the wrong update ID", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "statev2.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        const encodedDatabasePath = JSON.stringify(databasePath);
        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.equal(state.update?.status, "rolled-back");
        assert.equal(
          state.update?.status === "rolled-back" ? state.update.reason : undefined,
          "invalid-prepared",
        );
      }),
    );

    it.effect.each(["file", "symlink", "dangling symlink"] as const)(
      "restores the database when a migrating trial exits, with the database a %s",
      (kind) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-db-" });
          const statePath = path.join(root, "runtime", "service-state.json");
          const databasePath = configuredDatabasePathForBaseDir(root);
          const databaseFile =
            kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
          const linkTarget = kind === "dangling symlink" ? "../original.sqlite" : databaseFile;
          const original = "database before migration";
          yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
          if (kind === "dangling symlink") {
            yield* fs.makeDirectory(path.join(root, "data", "sub"));
            yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
          } else {
            yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
          }
          yield* fs.writeFileString(databaseFile, original);
          if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
          const encodedDatabasePath = JSON.stringify(databasePath);
          const childSource = `
import {
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(context.update.dbPath + "-wal", "trial wal");
  writeFileSync(context.update.dbPath + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
          for (const version of ["1.0.0", "1.1.0"]) {
            yield* writeFakeRuntime(
              fs,
              path,
              path.join(root, "runtime", "versions", version),
              childSource,
            );
          }
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
            }),
          );

          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
          );
          yield* Effect.promise(() =>
            launcher.run().then(
              () => Promise.reject(new Error("launcher unexpectedly completed")),
              () => Promise.resolve(),
            ),
          );

          const state = yield* Effect.promise(() => readServiceState(statePath));
          assert.equal(state.activeVersion, "1.0.0");
          assert.equal(state.update?.status, "rolled-back");
          assert.equal(yield* fs.readFileString(databaseFile), original);
          if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
          assert.isFalse(yield* fs.exists(path.join(root, "original.sqlite")));
          assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
          assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
          const updateId = state.update?.id;
          assert.isDefined(updateId);
          const snapshot = path.join(
            root,
            "runtime",
            "db-backup",
            `${updateId}.retained`,
            "database",
          );
          assert.equal(yield* fs.readFileString(snapshot), original);
          if (kind === "dangling symlink") return;
          // Simulate a crash after the rollback was recorded but before the snapshot was renamed.
          if (kind === "file") {
            yield* fs.rename(
              path.dirname(snapshot),
              path.join(root, "runtime", "db-backup", updateId),
            );
          }
          // A service manager can restart the launcher repeatedly if the old server cannot boot.
          const restarted = new Launcher(root, state);
          yield* Effect.promise(() => restarted.run().catch(() => undefined));
          assert.equal(yield* fs.readFileString(snapshot), original);
        }),
    );
  });

  type OnlineBackupScenario =
    | "wal"
    | "delete"
    | "wal-crash"
    | "wal-bad-copy"
    | "wal-bad-header"
    | "wal-bystander"
    | "wal-idle-connection"
    | "wal-shrunk";

  const runOnlineBackupScenario = (
    scenario: OnlineBackupScenario,
    options: { readonly sharedCpShim?: boolean; readonly accelerateTimers?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      // macOS `cp -c` replaces the file, so a connection that predates the restore cannot write.
      if (scenario === "wal-idle-connection" && (yield* HostProcess.Platform) === "darwin") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const journalMode = scenario === "delete" ? "delete" : "wal";
      const crash = scenario === "wal-crash";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-online-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const observationsPath = path.join(root, "observations.json");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      // SQLite keeps -wal beside the symlink's target, so the backup must restore it there.
      yield* fs.symlink("actual.sqlite", databasePath);
      const seed = new NodeSqlite.DatabaseSync(databasePath);
      seed.exec(`
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = ${journalMode};
        CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO orchestration_events (payload) SELECT 'before the update ' || i FROM n;
      `);
      seed.close();

      const encoded = JSON.stringify({
        root,
        databasePath,
        observationsPath,
        journalMode,
        crash,
        damageCopy: scenario === "wal-bad-copy",
        damageHeader: scenario === "wal-bad-header",
        shrink: scenario === "wal-shrunk",
        bystander:
          scenario === "wal-bystander"
            ? "reader"
            : scenario === "wal-idle-connection"
              ? "idle"
              : null,
      });
      const childSource = `
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.observationsPath + ".trial", JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id).sort(),
  ));
  const trial = new DatabaseSync(context.update.dbPath);
  trial.exec("PRAGMA journal_mode = " + paths.journalMode + "; INSERT INTO orchestration_events (payload) VALUES ('trial');");
  trial.close();
  process.exit(1);
} else if (context.update === undefined) {
  if (paths.bystander) {
    // A CLI command or sqlite3 session that opened the database before the update. The reader
    // closes after the rollback, which used to checkpoint into and delete the restored files.
    // The idle one first uses its connection after the rollback and must see the restored file.
    // Named pipes: each side blocks until the other writes, with no polling.
    execFileSync("mkfifo", [paths.root + "/close-bystander", paths.root + "/bystander-closed"]);
    const bystander = spawn(process.execPath, ["--input-type=module", "-e", \`
      import { DatabaseSync } from "node:sqlite";
      import { readFile, writeFile } from "node:fs/promises";
      const db = new DatabaseSync(\${JSON.stringify(paths.databasePath)});
      const idle = \${JSON.stringify(paths.bystander === "idle")};
      if (!idle) db.prepare("SELECT count(*) FROM orchestration_events").get();
      process.stdout.write("ready");
      // A blocked pipe open keeps process.exit from finishing; a signal ends the process.
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 60_000);
      await readFile(\${JSON.stringify(paths.root)} + "/close-bystander");
      let result = "closed";
      try {
        if (idle) db.exec("INSERT INTO orchestration_events (payload) VALUES ('from bystander')");
        db.close();
      } catch {
        result = "failed";
      }
      await writeFile(\${JSON.stringify(paths.root)} + "/bystander-closed", result);
      process.exit(0);
    \`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve, reject) => {
      bystander.stdout.once("data", resolve);
      bystander.once("exit", () => reject(new Error("The bystander exited before it was ready.")));
    });
    bystander.stdout.destroy();
    bystander.unref();
  }
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = " + paths.journalMode + ";");
  const insert = db.prepare("INSERT INTO orchestration_events (payload) VALUES (?)");
  // Keep page one out of the WAL so it cannot mask the damaged header.
  if (paths.damageHeader) {
    insert.run("written while serving");
    insert.run("last write before stopping");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  // Leave the vacuum's smaller size in the WAL, for the cp shim to checkpoint mid-copy.
  if (paths.shrink) {
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE filler (data BLOB); INSERT INTO filler VALUES (zeroblob(1000000)); PRAGMA wal_checkpoint(TRUNCATE); DROP TABLE filler;");
    db.prepare("PRAGMA incremental_vacuum").all();
    insert.run("written while serving");
  }
  let writtenCount = 0;
  const writer = setInterval(() => {
    if (!paths.damageHeader && !paths.shrink) {
      insert.run("written while serving");
      if (++writtenCount === 2) process.send("written");
    }
  }, 1);
  const stop = () => {
    clearInterval(writer);
    if (!paths.damageHeader) insert.run("last write before stopping");
    const backupRoot = paths.root + "/runtime/db-backup";
    if (paths.damageCopy || paths.damageHeader) {
      const staged = backupRoot + "/" + readdirSync(backupRoot)[0] + "/database";
      writeFileSync(staged, paths.damageHeader ? Buffer.alloc(statSync(staged).size) : "unreadable snapshot");
    }
    writeFileSync(paths.observationsPath, JSON.stringify({
      backupsAtStop: readdirSync(backupRoot).map((entry) => readdirSync(backupRoot + "/" + entry)),
      rows: db.prepare("SELECT count(*) AS n FROM orchestration_events").get().n,
    }));
    if (!paths.crash) db.close();
    process.exit(paths.crash ? 1 : 0);
  };
  process.once("SIGTERM", stop);
  if (paths.crash) {
    process.on("message", (message) => {
      if (message.type === "update-accepted") stop();
    });
  }
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
} else {
  if (paths.bystander) {
    // The bystander closes after the restore and before this server opens the database.
    // A bystander that is gone never opens its end of the pipes. A blocked pipe open keeps
    // process.exit from finishing, so fail with a signal instead of hanging.
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 30_000);
    await writeFile(paths.root + "/close-bystander", "close");
    if ((await readFile(paths.root + "/bystander-closed", "utf8")) !== "closed") process.exit(1);
    const db = new DatabaseSync(paths.databasePath);
    db.exec("INSERT INTO orchestration_events (payload) VALUES ('after rollback')");
    db.close();
  }
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      // Linux reflinks online, whatever filesystem and kernel run the test: a shim stands in
      // for the reflink. macOS `cp -c` clones offline.
      const shrink = scenario === "wal-shrunk";
      const canClone = !shrink && (yield* HostProcess.Platform) === "linux";
      if ((canClone || shrink) && !options.sharedCpShim) {
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin);
        yield* fs.writeFileString(
          path.join(bin, "cp"),
          `#!${process.execPath}
const [source, destination] = process.argv.slice(-2);
if (${shrink} && destination.endsWith(".staging/database")) {
  const db = new (require("node:sqlite").DatabaseSync)(source);
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  db.close();
}
require("node:fs").copyFileSync(source, destination);
`,
        );
        yield* fs.chmod(path.join(bin, "cp"), 0o755);
        vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      }
      const logs: Array<string> = [];
      const accelerated = options.accelerateTimers ? yield* useAcceleratedTimers() : undefined;
      const handoffArmed = accelerated?.armWaiter(HANDOFF_DELAY_MS);
      let seenPollTimers = accelerated?.countFor(DATABASE_LOCK_POLL_MS) ?? 0;
      const written =
        accelerated && scenario !== "wal-shrunk" && scenario !== "wal-bad-header"
          ? Promise.withResolvers<void>()
          : undefined;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { canClone: async () => canClone, cloneBlocksReads: async () => false },
          writeLog: (line) => logs.push(line),
          ...(written === undefined
            ? {}
            : {
                onChildSpawn: (child) => {
                  child.on("message", (message) => {
                    if (message === "written") written.resolve();
                  });
                },
              }),
        },
      );
      const running = launcher.run().then(
        () => Promise.reject(new Error("launcher unexpectedly completed")),
        () => Promise.resolve(),
      );
      let runningSettled = false;
      const runningDone = running.then(
        () => {
          runningSettled = true;
        },
        () => {
          runningSettled = true;
        },
      );
      if (handoffArmed !== undefined) {
        yield* Effect.promise(() =>
          Promise.race([
            Promise.all([handoffArmed, written?.promise ?? Promise.resolve()]).then(() =>
              vi.advanceTimersByTimeAsync(HANDOFF_DELAY_MS),
            ),
            runningDone,
          ]),
        );
      }
      if (accelerated !== undefined) {
        // Drive 100ms poll timers across both checkpointUpToSnapshot (during Linux online backup)
        // and lockDatabase (during rollback) without advancing PREPARED_TIMEOUT_MS.
        yield* Effect.promise(async () => {
          while (!runningSettled) {
            const currentCount = accelerated.countFor(DATABASE_LOCK_POLL_MS);
            if (currentCount > seenPollTimers) {
              seenPollTimers = currentCount;
              await vi.advanceTimersByTimeAsync(DATABASE_LOCK_POLL_MS);
              continue;
            }
            await Promise.race([accelerated.armWaiter(DATABASE_LOCK_POLL_MS), runningDone]);
          }
        });
      }
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "rolled-back");
      const observed = JSON.parse(yield* fs.readFileString(observationsPath));
      // A WAL database's main file is copied before the server is asked to stop; others fall back offline.
      assert.deepEqual(
        observed.backupsAtStop,
        journalMode === "wal" && !crash ? [["database"]] : [],
      );
      assert.isAbove(observed.rows, crash ? 500 : 501);
      if (shrink) {
        assert.notInclude(logs.join(""), "backing it up offline");
      }
      // Only the online copy holds no -shm: the offline fallback copies the one the server left.
      if (scenario === "wal" || scenario === "delete") {
        assert.deepEqual(
          JSON.parse(yield* fs.readFileString(`${observationsPath}.trial`)),
          journalMode === "wal" ? ["database", "database-wal"] : ["database"],
        );
      }
      const restored = new NodeSqlite.DatabaseSync(databasePath);
      try {
        assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.equal(
          restored.prepare("SELECT count(*) AS n FROM orchestration_events").get()?.n,
          observed.rows +
            (scenario === "wal-bystander" ? 1 : scenario === "wal-idle-connection" ? 2 : 0),
        );
        assert.equal(
          restored
            .prepare("SELECT count(*) AS n FROM orchestration_events WHERE payload = 'trial'")
            .get()?.n,
          0,
        );
        assert.equal(
          restored
            .prepare(
              "SELECT count(*) AS n FROM orchestration_events WHERE payload = 'last write before stopping'",
            )
            .get()?.n,
          1,
        );
      } finally {
        restored.close();
      }
    });

  describe.concurrent("online backup scenarios", () => {
    let sharedBinDir: string | undefined;
    beforeAll(async () => {
      if (HostProcess.Platform.defaultValue() !== "linux") return;
      const tmpRoot = NodeOS.tmpdir();
      sharedBinDir = await NodeFSP.mkdtemp(`${tmpRoot}/t3-service-cp-shim-`);
      const cpPath = `${sharedBinDir}/cp`;
      await NodeFSP.writeFile(
        cpPath,
        `#!${process.execPath}\nconst [source, destination] = process.argv.slice(-2);\nrequire("node:fs").copyFileSync(source, destination);\n`,
      );
      await NodeFSP.chmod(cpPath, 0o755);
      vi.stubEnv("PATH", `${sharedBinDir}:${process.env.PATH ?? ""}`);
    });
    afterAll(async () => {
      if (sharedBinDir !== undefined) {
        vi.unstubAllEnvs();
        await NodeFSP.rm(sharedBinDir, { recursive: true, force: true });
        sharedBinDir = undefined;
      }
    });

    it.effect.each([
      "wal",
      "delete",
      "wal-crash",
      "wal-bad-copy",
      "wal-bad-header",
      "wal-idle-connection",
    ] as const)("backs up a %s database and restores its final state", (scenario) =>
      runOnlineBackupScenario(scenario, { sharedCpShim: true }),
    );
  });

  it.effect.each(["wal-bystander", "wal-shrunk"] as const)(
    "backs up a %s database and restores its final state",
    (scenario) => runOnlineBackupScenario(scenario, { accelerateTimers: true }),
  );

  it.effect.each(["full", "slow"] as const)(
    "refuses a %s backup check and leaves the server running",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "statev2.sqlite");
        const replyPath = path.join(root, "rejection.txt");
        const trialMarker = path.join(root, "trial-started");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "database");
        const retained = path.join(root, "runtime", "db-backup", "old.retained");
        yield* fs.makeDirectory(retained, { recursive: true });
        yield* fs.writeFileString(path.join(retained, "database"), "previous rollback");
        const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
        const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        if (scenario === "slow") {
          vi.useFakeTimers({ toFake: ["performance"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        }
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            backupSpaceProbe: {
              readFreeBytes: async () => {
                assert.isFalse(NodeFS.existsSync(retained));
                if (scenario === "full") return 0;
                vi.advanceTimersByTime(26_000);
                return 1024 ** 4;
              },
              canClone: () => Promise.resolve(true),
            },
          },
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const reason = yield* fs.readFileString(replyPath);
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.include(
          reason,
          scenario === "full" ? "Not enough free disk space" : "took too long",
        );
        assert.include(reason, "The server was not stopped");
        assert.isFalse(yield* fs.exists(trialMarker));
        assert.equal(state.activeVersion, "1.0.0");
        assert.isUndefined(state.update);
      }),
  );

  it.effect("takes over a restart a local update deferred when asked to update to it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-deferred-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", ".restart-pending");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const replyPath = path.join(root, "reply.txt");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ statePath, restartPending, databasePath, replyPath });
      const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update === undefined) {
  // What \`t3 update\` writes when the restart is deferred.
  writeFileSync(paths.statePath, JSON.stringify({ protocol: ${SERVICE_LAUNCHER_PROTOCOL}, activeVersion: "1.1.0" }));
  writeFileSync(paths.restartPending, "1.1.0\\n");
  process.on("message", (message) => {
    if (message.type === "update-accepted" || message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.type === "update-accepted" ? "accepted" : message.reason);
      process.send("replied");
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const replied = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          onChildSpawn: (child) => {
            child.on("message", (message) => {
              if (message === "replied") replied.resolve();
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => replied.promise);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.equal(yield* fs.readFileString(replyPath), "accepted");
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  it.effect("holds its lock while it serves and stops the server over IPC, marker set", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-control-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const reportPath = path.join(root, "stopped-with-marker");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({
        databasePath,
        reportPath,
        markerPath: path.join(root, "runtime", SERVICE_STOP_MARKER_FILE),
      });
      const childSource = `
const fs = require("node:fs");
const paths = ${encoded};
process.on("message", (message) => {
  if (message.type !== "stop") return;
  fs.writeFileSync(paths.reportPath, String(fs.existsSync(paths.markerPath)));
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const lockPath = serviceLauncherLockPath(root);
      const serving = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          lockPath,
          stopChildOverIpc: true,
          // The update request proves the child is up; refusing it leaves the server running.
          backupSpaceProbe: {
            readFreeBytes: () => {
              serving.resolve();
              return Promise.resolve(0);
            },
            canClone: () => Promise.resolve(false),
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => Promise.race([serving.promise, running]));

      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      // What losing the task's console does.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(reportPath), "true");
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
    }),
  );

  it.effect("aborts the online database copy on Windows when stopped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-online-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const backupRoot = path.join(root, "runtime", "db-backup");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      const databaseBytes = 5 * 1024 ** 2;
      const childSource = `
const { DatabaseSync } = require("node:sqlite");
const databasePath = ${JSON.stringify(databasePath)};
const db = new DatabaseSync(databasePath);
db.exec("PRAGMA journal_mode = WAL; CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY);");
// The checkpointed database spans more than one copy chunk.
db.exec("CREATE TABLE filler (payload BLOB); INSERT INTO filler VALUES (zeroblob(${databaseBytes}));");
db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO orchestration_events DEFAULT VALUES;");
process.on("message", (message) => { if (message.type === "stop") process.exit(0); });
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const copying = Promise.withResolvers<void>();
      const releaseCopy = Promise.withResolvers<void>();
      let writtenChunks = 0;
      let copied = 0;
      const open = NodeFSP.open;
      const openSpy = vi
        .spyOn(NodeFSP, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const file = await open(filePath, flags, mode);
          if (
            flags === "w" &&
            typeof filePath === "string" &&
            path.basename(filePath) === "database" &&
            path.dirname(filePath).endsWith(".staging") &&
            path.dirname(path.dirname(filePath)) === backupRoot
          ) {
            const writeFile = file.writeFile.bind(file);
            file.writeFile = async (...args) => {
              await writeFile(...args);
              writtenChunks += 1;
              copied = (await file.stat()).size;
              // Pause after the first write until Stop has requested cancellation.
              if (writtenChunks === 1) {
                copying.resolve();
                await releaseCopy.promise;
              }
            };
          }
          return file;
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          openSpy.mockRestore();
          Object.defineProperty(process, "platform", platform);
        }),
      );
      const { armWaiter } = yield* useAcceleratedTimers();
      const handoffArmed = armWaiter(HANDOFF_DELAY_MS);
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          stopChildOverIpc: true,
          backupSpaceProbe: {
            readFreeBytes: () => Promise.resolve(1024 ** 4),
            readCloneMetadataSpace: () => Promise.resolve(undefined),
            // Runs just before the copy; the fake runtimes only start on the real platform.
            canClone: async () => {
              Object.defineProperty(process, "platform", { ...platform, value: "win32" });
              return false;
            },
          },
        },
      );
      const running = launcher.run();
      const stop = () => {
        const stopped = launcher.stop("SIGTERM");
        releaseCopy.resolve();
        return stopped;
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          vi.useRealTimers();
          return stop();
        }),
      );
      yield* Effect.promise(() =>
        Promise.race([
          handoffArmed.then(() => vi.advanceTimersByTimeAsync(HANDOFF_DELAY_MS)),
          running,
        ]),
      );
      yield* Effect.promise(() => Promise.race([copying.promise, running]));
      yield* Effect.promise(stop);
      yield* Effect.promise(() => running);

      assert.isAbove(copied, 0);
      assert.isBelow(copied, databaseBytes);
      assert.equal(writtenChunks, 1, "Stop aborts the copy before the next chunk");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      expect(state.update).toMatchObject({ status: "pending", phase: "accepted" });
      assert.deepEqual(yield* fs.readDirectory(backupRoot), []);
    }),
  );

  it.effect("leaves a pending update alone when stopped while it starts up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-startup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      // Recovery would roll this back: the target runtime is missing.
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: path.join(root, "userdata", "statev2.sqlite"),
          status: "pending",
          phase: "accepted" as const,
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lockPath = serviceLauncherLockPath(root);
      const launcher = new Launcher(root, pending, { lockPath });

      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // The lock is released only once the launcher is done with the home.
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
    }),
  );

  it.effect("starts no trial when stopped during the pre-update backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const childSource = "setInterval(() => {}, 1000);\n";
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const dbPath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(dbPath, "database");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
          phase: "accepted" as const,
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const spawned: Array<string> = [];
      const launcher = new Launcher(root, pending, {
        onChildSpawn: (child) => {
          spawned.push(child.spawnargs.join(" "));
        },
      });

      // Recovery is already queued, so this stop lands while the backup runs.
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // A trial started here arms its 30-minute prepared timer, which keeps the stopped launcher alive.
      assert.deepEqual(spawned, []);
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
      const backupDir = path.join(root, "runtime", "db-backup", "update-1");
      assert.isFalse(yield* fs.exists(backupDir));
      assert.isFalse(yield* fs.exists(`${backupDir}.staging`));
    }),
  );

  it.effect.each(["copies", "rejects clone flags"] as const)(
    "keeps WAL commits in the backup when another process closes the database mid-copy and cp %s",
    (cp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-bystander-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const dbPath = path.join(root, "userdata", "statev2.sqlite");
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

        // A server stopped with its latest commits only in the WAL.
        const server = new NodeSqlite.DatabaseSync(dbPath);
        server.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        server.exec(
          "CREATE TABLE events (payload TEXT); INSERT INTO events VALUES ('checkpointed');",
        );
        server.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO events VALUES ('only in WAL');");
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.copyFile(`${dbPath}${suffix}`, `${dbPath}${suffix}.left`);
        }
        server.close();
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.rename(`${dbPath}${suffix}.left`, `${dbPath}${suffix}`);
        }

        // A CLI command such as `t3 auth session issue` opens and closes the database mid-copy.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          path.join(bin, "cp"),
          `#!${process.execPath}
const { copyFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [source, destination] = args.slice(-2);
const rejected = ${cp === "rejects clone flags"} && args.length > 2;
if (!rejected) copyFileSync(source, destination);
if (destination.endsWith("/database") || destination.endsWith("/database-wal")) {
  const bystander = new (require("node:sqlite").DatabaseSync)(source.replace(/-wal$/, ""));
  bystander.prepare("SELECT count(*) FROM sqlite_schema").get();
  bystander.close();
}
process.exit(rejected ? 1 : 0);
`,
        );
        yield* fs.chmod(path.join(bin, "cp"), 0o755);
        // The launcher only shells out to cp on Linux and macOS.
        vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
process.exit(context.update?.status === "pending" ? 1 : 0);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        const pending = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
            phase: "accepted" as const,
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, pending));
        const launcher = new Launcher(root, pending, {
          backupSpaceProbe: { canClone: async () => false },
        });
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const restored = new NodeSqlite.DatabaseSync(dbPath);
        try {
          assert.deepEqual(
            restored
              .prepare("SELECT payload FROM events ORDER BY rowid")
              .all()
              .map((row) => row.payload),
            ["checkpointed", "only in WAL"],
          );
        } finally {
          restored.close();
        }
      }),
  );

  it.effect("waits for space when a rollback cannot copy the database backup back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-restore-full-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      // An open connection makes the restore copy into a second file.
      const bystander = new NodeSqlite.DatabaseSync(dbPath);
      yield* Effect.addFinalizer(() => Effect.sync(() => bystander.close()));
      bystander.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (payload TEXT)");
      bystander.exec("INSERT INTO events VALUES ('before trial')");

      // Refuse cp for that file, so the launcher copies through node:fs, where the disk is full.
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(
        path.join(bin, "cp"),
        '#!/bin/sh\ncase "$*" in *.restore-*) exit 1 ;; esac\nexec /bin/cp "$@"\n',
      );
      yield* fs.chmod(path.join(bin, "cp"), 0o755);
      vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      let full = true;
      const failed = Promise.withResolvers<void>();
      const copyFile = NodeFSP.copyFile;
      const copy = vi
        .spyOn(NodeFS.promises, "copyFile")
        .mockImplementation(async (from, to, mode) => {
          if (full && String(to).includes(".restore-")) {
            failed.resolve();
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          }
          return copyFile(from, to, mode);
        });
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          copy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );

      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") process.exit(1);
process.on("message", () => {});
process.send("ready");
`,
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
          phase: "accepted",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const { armWaiter } = yield* useAcceleratedTimers({ includeIntervals: true });
      const firstLockArmed = armWaiter(DATABASE_LOCK_POLL_MS);
      const waiting = Promise.withResolvers<"waiting">();
      const ready = Promise.withResolvers<"ready">();
      const launcher = new Launcher(root, pending, {
        backupSpaceProbe: { canClone: async () => false },
        writeLog: (line) => {
          if (line.includes("Waiting for free space")) waiting.resolve("waiting");
        },
        onChildSpawn: (child) => {
          child.on("message", (message) => {
            if (message === "ready") ready.resolve("ready");
          });
        },
      });
      const ended = launcher.run().then(
        () => "launcher ended",
        (error: unknown) => `launcher ended: ${String(error)}`,
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          vi.useRealTimers();
          await launcher.stop("SIGTERM");
          await ended;
        }),
      );

      yield* Effect.promise(() =>
        Promise.race([
          firstLockArmed.then(() => vi.advanceTimersByTimeAsync(DATABASE_LOCK_WAIT_MS + 100)),
          ended,
        ]),
      );
      yield* Effect.promise(() => Promise.race([failed.promise, ended]));
      assert.equal(yield* Effect.promise(() => Promise.race([waiting.promise, ended])), "waiting");
      full = false;
      const secondLockArmed = armWaiter(DATABASE_LOCK_POLL_MS);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() =>
        Promise.race([
          secondLockArmed.then(() => vi.advanceTimersByTimeAsync(DATABASE_LOCK_WAIT_MS + 100)),
          ended,
        ]),
      );
      assert.equal(yield* Effect.promise(() => Promise.race([ready.promise, ended])), "ready");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      const restored = new NodeSqlite.DatabaseSync(dbPath);
      try {
        assert.equal(restored.prepare("SELECT payload FROM events").get()?.payload, "before trial");
      } finally {
        restored.close();
      }
    }),
  );

  it.effect("logs why the pre-update database backup failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-failed-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "statev2.sqlite");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "process.exit(0);",
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
          phase: "accepted" as const,
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lines: Array<string> = [];
      const launcher = new Launcher(root, pending, {
        backupSpaceProbe: { canClone: async () => false },
        writeLog: (line) => lines.push(line),
      });
      yield* Effect.promise(() => launcher.run().catch(() => undefined));

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "failed");
      assert.equal(
        state.update?.status === "failed" ? state.update.reason : undefined,
        "db-backup-failed",
      );
      assert.isTrue(
        lines.some((line) => line.includes("Backing up the database") && line.includes("ENOENT")),
      );
    }),
  );

  it.effect("records no update when the server exits during the backup check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-exit-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath });
      const childSource = `
const paths = ${encoded};
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath }, () =>
  process.exit(3),
);
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: {
            readFreeBytes: () => {
              const child = spawnedChildren.at(-1)!;
              return new Promise((resolve) => {
                if (!child.connected) resolve(Number.MAX_SAFE_INTEGER);
                else child.once("disconnect", () => resolve(Number.MAX_SAFE_INTEGER));
              });
            },
          },
        },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => new Error("launcher unexpectedly completed"),
          (cause: unknown) => cause as Error,
        ),
      );

      assert.include(failure.message, "Active child exited unexpectedly (3)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("reclaims partial backups left by killed updates before checking space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-orphan-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const backupRoot = path.join(root, "runtime", "db-backup");
      const orphan = path.join(backupRoot, "earlier-update.staging");
      const completed = path.join(backupRoot, "completed-update");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "database"), "partial copy");
      yield* fs.makeDirectory(completed);
      yield* fs.writeFileString(path.join(completed, "database"), "complete copy");

      // The orphan is what keeps this disk too full for a full copy.
      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, {
          readFreeBytes: () => Promise.resolve((NodeFS.existsSync(orphan) ? 8 : 11) * 1024 ** 3),
          canClone: () => Promise.resolve(false),
        }),
      );

      assert.isUndefined(blocker);
      assert.isFalse(yield* fs.exists(orphan));
      assert.isTrue(yield* fs.exists(path.join(completed, "database")));
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            canClone: () => Promise.resolve(cloneable),
          }),
        );

      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      const blocker = yield* check(8 * 1024 ** 3, false);
      assert.include(blocker ?? "", "Not enough free disk space");
      assert.include(blocker ?? "", "10.8 GB needed, 8.0 GB free");
      assert.include(blocker ?? "", "The server was not stopped");
    }),
  );

  it.effect("refuses updates when btrfs metadata cannot hold a reflinked backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-metadata-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 8 * 1024 ** 3);
      const check = (
        metadata: { readonly free: number; readonly needed: number } | undefined,
        cloneable = true,
        signal?: AbortSignal,
      ) =>
        Effect.promise(() =>
          databaseBackupBlocker(
            root,
            databasePath,
            {
              readFreeBytes: () => Promise.resolve(1024 ** 4),
              canClone: () => Promise.resolve(cloneable),
              readCloneMetadataSpace: () => Promise.resolve(metadata),
            },
            signal,
          ),
        );

      const tight = { free: 256 * 1024 ** 2, needed: 512 * 1024 ** 2 };
      assert.isUndefined(yield* check(undefined));
      assert.include((yield* check(undefined, true, AbortSignal.abort())) ?? "", "took too long");
      assert.isUndefined(yield* check({ free: 1024 ** 3, needed: 512 * 1024 ** 2 }));
      assert.isUndefined(yield* check(tight, false));
      const blocker = yield* check(tight);
      assert.include(blocker ?? "", "metadata");
      assert.include(blocker ?? "", "512 MB needed, 256 MB free");
      assert.include(blocker ?? "", "The server was not stopped");
      // A missing filefrag must leave the extent count unknown, not guess one per page.
      assert.isUndefined(
        yield* Effect.promise(() => countExtents(databasePath, path.join(root, "no-filefrag"))),
      );
    }),
  );

  it.effect("returns to the previous executable when the pretrial backup fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-failed-" });
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "process.exit(0);\n",
        );
      }
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "backup-failure",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "accepted",
          },
        }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "failed");
      assert.equal(
        state.update?.status === "failed" ? state.update.reason : undefined,
        "db-backup-failed",
      );
      assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", "backup-failure")));
    }),
  );

  it.effect("fences authority without replacing a missing rollback baseline", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-missing-backup-",
      });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.join(root, "userdata"), { recursive: true });
      yield* fs.writeFileString(databasePath, "SQLite format 3\0trial-modified database");
      yield* fs.writeFileString(
        path.join(root, "userdata", "environment-id"),
        "environment-missing-backup\n",
      );
      initializeNativeStoreAuthority(
        path.join(root, "native-store-authority"),
        "environment-missing-backup",
      );
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "missing-backup-update",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "trial-ready",
          },
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const authority = readNativeStoreAuthorityState(path.join(root, "native-store-authority"));
      assert.equal(authority.state, "fenced");
      assert.equal(
        yield* fs.readFileString(databasePath),
        "SQLite format 3\0trial-modified database",
      );
      assert.equal(
        (yield* Effect.promise(() => readServiceState(statePath))).update?.status,
        "pending",
      );
      assert.isFalse(
        yield* fs.exists(path.join(root, "runtime", "db-backup", "missing-backup-update")),
      );
    }),
  );

  it.effect("resumes a marked restore after abrupt authority writer death", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-restore-resume-",
      });
      const updateId = "restore-resume-update";
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      const backupDir = path.join(root, "runtime", "db-backup", updateId);
      yield* fs.makeDirectory(path.join(root, "userdata"), { recursive: true });
      yield* fs.makeDirectory(backupDir, { recursive: true });
      yield* fs.writeFileString(databasePath, "SQLite format 3\0trial-modified database");
      yield* fs.writeFileString(
        path.join(root, "userdata", "environment-id"),
        "environment-restore-resume\n",
      );
      yield* fs.writeFileString(path.join(backupDir, "database"), "SQLite format 3\0original");
      yield* fs.writeFileString(path.join(backupDir, ".restore-pending"), "");
      initializeNativeStoreAuthority(
        path.join(root, "native-store-authority"),
        "environment-restore-resume",
      );

      const authorityStateDir = path.join(root, "native-store-authority");
      const crash = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import fs from "node:fs";
          import {
  syncBuiltinESMExports,
} from "node:module";
          const authority = await import(process.argv[1]);
          const statePath = authority.nativeStoreAuthorityPaths(process.argv[2]).statePath;
          const rename = fs.renameSync;
          fs.renameSync = (...args) => {
            rename(...args);
            if (args[1] === statePath) process.kill(process.pid, "SIGKILL");
          };
          syncBuiltinESMExports();
          authority.fenceNativeStoreAuthority(process.argv[2], "environment-restore-resume");
          throw new Error("writer unexpectedly survived");
        `,
          new URL("./environment/nativeStoreAuthorityPersistence.ts", import.meta.url).href,
          authorityStateDir,
        ],
        { timeout: 10_000, encoding: "utf8" },
      );
      assert.isUndefined(crash.error);
      assert.equal(crash.signal, "SIGKILL");
      assert.equal(readNativeStoreAuthorityState(authorityStateDir).state, "fenced");
      assert.equal(readNativeStoreAuthorityState(authorityStateDir).store_generation, 1);
      assert.equal(
        yield* fs.readFileString(databasePath),
        "SQLite format 3\0trial-modified database",
      );

      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      const previousStarted = path.join(root, "previous-runtime-started");
      const previousStartedLiteral = JSON.stringify(previousStarted);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `require("node:fs").writeFileSync(${previousStartedLiteral}, "started"); process.exit(0);\n`,
      );

      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: updateId,
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
            phase: "trial-ready",
          },
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "failed");
      assert.equal(
        state.update?.status === "failed" ? state.update.reason : undefined,
        "rollback-interrupted",
      );
      assert.equal(yield* fs.readFileString(databasePath), "SQLite format 3\0original");
      assert.equal(
        readNativeStoreAuthorityState(path.join(root, "native-store-authority")).store_generation,
        2,
      );
      assert.isFalse(yield* fs.exists(backupDir));
      assert.equal(yield* fs.readFileString(previousStarted), "started");
    }),
  );
});

it("round-trips the historical stage explicitly and refuses legacy or malformed capability claims", () => {
  const binding = {
    baseDir: "/synthetic",
    dbPath: "/synthetic/userdata/statev2.sqlite",
    environmentId: "synthetic-environment",
    activeVersion: "0.0.0-preview.20261002.100",
    activeSourceSha: "a".repeat(40),
  };
  const qualified = {
    protocol: 2,
    stagedHandle: "12345678-1234-4234-8234-123456789abc",
    binding,
    receipt: {
      protocol: 1,
      repository: "Jones-Systems/Jones-Code",
      channel: "jones-main",
      version: "0.0.0-preview.20261002.101.1",
      sourceSha: "b".repeat(40),
      sourceTree: "c".repeat(40),
      installedSourceSha: "9".repeat(40),
      workflow: ".github/workflows/artifact-cli-linux.yml",
      runId: 101,
      runAttempt: 1,
      artifactId: 102,
      artifactDigest: `sha256:${"d".repeat(64)}`,
      archiveSha256: "e".repeat(64),
      payloadSha256: "f".repeat(64),
      platform: "linux",
      architecture: "x64",
    },
  };
  const update = {
    id: qualified.stagedHandle,
    fromVersion: "0.0.0-preview.20261002.100",
    targetVersion: "0.0.0-preview.20261002.101.1",
    dbPath: binding.dbPath,
    status: "pending",
    phase: "accepted",
    qualified,
  };
  const state = {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    activeVersion: "0.0.0-preview.20261002.100",
    update,
  };
  assert.deepEqual<unknown>(decodeServiceState(state), state);
  const context = {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    childVersion: update.targetVersion,
    qualifiedUpdatesProtocol: 1,
    qualifiedRecoveryProtocol: 1,
    update: { ...update, phase: "trial-ready" },
  };
  assert.deepEqual<unknown>(decodeServiceLauncherContext(JSON.stringify(context)), context);
  assert.isUndefined(decodeServiceLauncherContext(JSON.stringify({ ...context, update })));
  assert.isUndefined(
    decodeServiceLauncherContext(
      JSON.stringify({ ...context, qualifiedRecoveryProtocol: undefined }),
    ),
  );
  assert.isUndefined(
    decodeServiceState({
      ...state,
      update: { ...update, qualified: { ...qualified, protocol: 1 } },
    }),
  );
  const request = {
    type: "request-update",
    targetVersion: "0.0.0-preview.20261002.101.1",
    dbPath: binding.dbPath,
    stagedHandle: qualified.stagedHandle,
    qualifiedRecoveryProtocol: 1,
  };
  assert.deepEqual<unknown>(decodeServiceLauncherChildMessage(request), request);
  for (const qualifiedRecoveryProtocol of [undefined, null, 0, 2, "1", true]) {
    assert.isUndefined(
      decodeServiceLauncherContext(JSON.stringify({ ...context, qualifiedRecoveryProtocol })),
    );
    assert.isUndefined(
      decodeServiceLauncherChildMessage({ ...request, qualifiedRecoveryProtocol }),
    );
  }
  assert.isUndefined(decodeServiceLauncherChildMessage({ ...request, stagedHandle: undefined }));
});

it.layer(NodeServices.layer)("selection lease admission", (it) => {
  it.effect("refuses a stale launcher selection after a concurrent installer publishes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-selection-admission-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "unchanged database");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          `
process.on("message", message => {
  if (message === "request") process.send({type:"request-update", targetVersion:"1.1.0", dbPath:${JSON.stringify(databasePath)}});
  else if (message.type === "update-rejected") process.send({testRefused:message.reason});
});
process.send("testReady");
setInterval(() => {}, 1000);
`,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, { protocol: 4, activeVersion: "1.0.0" }),
      );
      yield* Effect.promise(async () => {
        const ready = Promise.withResolvers<void>();
        const refused = Promise.withResolvers<string>();
        let captured: NodeChildProcess.ChildProcess | undefined;
        const previousHook = spawnHook.current;
        spawnHook.current = (child) => {
          captured = child;
          child.on("message", (message) => {
            if (message === "testReady") ready.resolve();
            if (typeof message === "object" && message !== null && "testRefused" in message)
              refused.resolve(String(message.testRefused));
          });
        };
        const launcher = new Launcher(root, await readServiceState(statePath));
        const running = launcher.run();
        let release: (() => void) | undefined;
        try {
          await ready.promise;
          release = await acquireServiceSelectionLock(statePath);
          captured!.send("request");
          // Models the installer publishing while it exclusively holds this selection lease.
          await writeServiceState(statePath, { protocol: 4, activeVersion: "1.2.0" });
          release();
          release = undefined;
          expect(await refused.promise).toMatch(/selection changed/);
          expect((await readServiceState(statePath)).activeVersion).toBe("1.2.0");
          expect(await NodeFSP.readFile(databasePath, "utf8")).toBe("unchanged database");
        } finally {
          release?.();
          await launcher.stop("SIGTERM");
          await running;
          spawnHook.current = previousHook;
        }
      });
    }),
  );
});
