// oxlint-disable eslint/no-unsafe-finally -- Cleanup that cannot be proved complete deliberately fails the run from `finally`, even after an earlier result.
// oxlint-disable effecttsgo/node-builtin-import -- Runs the pinned Electron executable as Node with fixture-only SQLite state.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NativeWriterFence from "@t3tools/shared/jones/nativeWriterFence";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import desktopPackage from "../../../package.json" with { type: "json" };
import { resolveDesktopBaseDir, resolveDesktopStateDir } from "../../app/DesktopStatePaths.ts";
import {
  currentJonesDesktopOwner,
  holdJonesDesktopNativeWriterFence,
  readDesktopPackageMetadata,
  recoverJonesNativeStartup,
  settleInterruptedJonesActivation,
  reportJonesNativeStartupRefusal,
} from "./jonesNativeStartup.ts";
import { JonesNativeStartupRefusal } from "@t3tools/shared/jones/nativeWriterFence";
import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";

const nativePlatform = HostProcess.Platform.defaultValue();

type AsyncSpawnResult = {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
};

function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.ExecFileOptionsWithStringEncoding, "encoding"> & {
    readonly input?: string;
  } = {},
): Promise<AsyncSpawnResult> {
  const { input, ...execOptions } = options;
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { encoding: "utf8", ...execOptions },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        resolve({
          status: error ? (typeof code === "number" ? code : null) : 0,
          signal: child.signalCode,
          stdout: String(stdout),
          stderr: String(stderr),
          ...(error && typeof code !== "number" ? { error } : {}),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

const MIN_SHM_HEADROOM_BYTES = 256n * 1024n * 1024n;
let fixtureParentPromise: Promise<string> | undefined;
function resolveFixtureParent(): Promise<string> {
  fixtureParentPromise ??= (async () => {
    const fallback = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
    // Avoid ext4 fsync serialization under concurrent Linux tests while keeping
    // "tmp" out of appPath (the helper refuses an app below a folder named tmp).
    if (nativePlatform === "linux") {
      const uid = NodeOS.userInfo().uid;
      const shmParent = NodePath.join("/dev/shm", `jones-updater-test-fixtures-${uid}`);
      try {
        const fsStats = await NodeFSP.statfs("/dev/shm", { bigint: true });
        if (fsStats.bavail * fsStats.bsize >= MIN_SHM_HEADROOM_BYTES) {
          await NodeFSP.mkdir(shmParent, { recursive: true, mode: 0o700 });
          const stat = await NodeFSP.lstat(shmParent);
          if (
            !stat.isSymbolicLink() &&
            stat.isDirectory() &&
            stat.uid === uid &&
            (stat.mode & 0o777) === 0o700
          ) {
            const probeDir = await NodeFSP.mkdtemp(NodePath.join(shmParent, "exec-probe-"));
            try {
              const probe = NodePath.join(probeDir, "probe");
              const handle = await NodeFSP.open(probe, "wx", 0o700);
              await handle.close();
              await NodeFSP.access(probe, NodeFSP.constants.W_OK | NodeFSP.constants.X_OK);
              return shmParent;
            } finally {
              await NodeFSP.rm(probeDir, { recursive: true, force: true });
            }
          }
        }
      } catch {
        // Fall back to ~/.cache if /dev/shm is unavailable, small, read-only, noexec, or unowned.
      }
    }
    await NodeFSP.mkdir(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  })();
  return fixtureParentPromise;
}

let updateRecordsPromise: Promise<ReadonlyArray<string>> | undefined;
function readUpdateRecords(): Promise<ReadonlyArray<string>> {
  updateRecordsPromise ??= (async () => {
    const [definitions] = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()");
    const result = await spawnAsync("/usr/bin/python3", ["-"], {
      input: definitions + "\nprint('\\n'.join(UPDATE_RECORDS))",
      timeout: 15_000,
    });
    if (result.status !== 0) {
      throw new Error(`Failed to read UPDATE_RECORDS: ${result.stderr}`);
    }
    return result.stdout.trim().split("\n");
  })();
  return updateRecordsPromise;
}

const fixtureHome = NodePath.resolve("fixture-home");
it.each([
  [undefined, NodePath.join(fixtureHome, ".t3")],
  ["", NodePath.join(fixtureHome, ".t3")],
  ["   ", NodePath.join(fixtureHome, ".t3")],
  ["~", fixtureHome],
  [" ~/Jones ", NodePath.join(fixtureHome, "Jones")],
  ["~\\Jones", NodePath.join(fixtureHome, "Jones")],
  ["relative", "relative"],
  [NodePath.resolve("absolute"), NodePath.resolve("absolute")],
] as const)("checks ownership of the desktop state for T3CODE_HOME=%s", (value, expected) => {
  using fence = vi
    .spyOn(NativeWriterFence, "holdJonesNativeWriterFence")
    .mockReturnValue(undefined);
  const t3Home = Option.fromUndefinedOr(value);
  const joinPath = NodePath.join;
  const baseDir = resolveDesktopBaseDir({ homeDirectory: fixtureHome, joinPath, t3Home });
  expect(baseDir).toBe(expected);
  for (const isDevelopment of [false, true]) {
    holdJonesDesktopNativeWriterFence({
      platform: "darwin",
      env: {
        T3CODE_HOME: value,
        VITE_DEV_SERVER_URL: isDevelopment ? "http://localhost" : undefined,
      },
      homeDirectory: fixtureHome,
      appDataDirectory: fixtureHome,
      version: "fixture",
      metadata: {},
    });
    const stateDir = resolveDesktopStateDir({ baseDir, isDevelopment, joinPath, t3Home });
    expect(stateDir).toBe(joinPath(expected, isDevelopment && !value?.trim() ? "dev" : "userdata"));
    expect(fence).toHaveBeenLastCalledWith(
      expect.objectContaining({
        home: baseDir,
        databasePath: joinPath(stateDir, "statev2.sqlite"),
      }),
    );
  }
});

it("starts without touching the profile on platforms without a native writer fence", () => {
  const input = {
    platform: "linux",
    env: {},
    homeDirectory: "/must-not-access/home",
    appDataDirectory: "/must-not-access/profile",
    version: "fixture",
    metadata: { name: "t3code" },
  };
  holdJonesDesktopNativeWriterFence(input);
  expect(currentJonesDesktopOwner()).toBeUndefined();
});

it.concurrent("the pinned Electron runtime supports the same SQLite reader/exclusive locking protocol as Python", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-electron-lease-"));
  const lease = NodePath.join(root, "lease.sqlite");
  try {
    const require = NodeModule.createRequire(import.meta.url);
    const electron = require("electron") as string;
    const python = String.raw`
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
try:
    connection.execute('BEGIN EXCLUSIVE')
except sqlite3.OperationalError as error:
    assert 'locked' in str(error), error
    assert sys.argv[2] == 'held'
else:
    assert sys.argv[2] == 'free'
finally: connection.close()
`;
    const script = `
      if (process.versions.electron !== ${JSON.stringify(desktopPackage.dependencies.electron)})
        throw new Error('Unexpected Electron runtime');
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      const database = new DatabaseSync(${JSON.stringify(lease)});
      database.exec("PRAGMA journal_mode=DELETE; CREATE TABLE lease (identity TEXT); INSERT INTO lease VALUES ('fixture'); BEGIN;");
      database.prepare('SELECT identity FROM lease').get();
      require('node:child_process').execFileSync('python3', ['-c', ${JSON.stringify(python)}, ${JSON.stringify(lease)}, 'held']);
      database.close();
    `;
    const result = await spawnAsync(electron, ["-e", script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    });
    expect(result.status, result.stderr).toBe(0);
    const free = await spawnAsync("python3", ["-c", python, lease, "free"], { timeout: 5000 });
    expect(free.status, free.stderr).toBe(0);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
    await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it.concurrent("admits secondary forwarding before claiming the established primary owner", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-secondary-owner-"));
  try {
    const home = await NodeFSP.realpath(root);
    const profile = NodePath.join(home, "profile");
    const databasePath = NodePath.join(home, "userdata", "statev2.sqlite");
    await NodeFSP.mkdir(profile);
    await NodeFSP.mkdir(NodePath.dirname(databasePath));
    await NodeFSP.mkdir(NodePath.join(home, "runtime"));
    await NodeFSP.writeFile(databasePath, "opaque state");
    const metadata = {
      name: "t3code",
      jonesSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: "a".repeat(40),
        tree: "b".repeat(40),
      },
    };
    await NodeFSP.writeFile(
      NodePath.join(home, "runtime", "jones-active-install.json"),
      JSON.stringify({
        protocol: 1,
        owner: "desktop",
        home,
        databasePath,
        profile,
        environmentId: "fixture",
        version: "fixture",
        sourceSha: metadata.jonesSource.sha,
        sourceTree: metadata.jonesSource.tree,
      }),
      { mode: 0o600 },
    );
    const input = {
      platform: "darwin",
      env: { T3CODE_HOME: home, T3CODE_DESKTOP_USER_DATA_DIR: profile },
      homeDirectory: home,
      appDataDirectory: home,
      version: "fixture",
      metadata,
    };
    const moduleUrl = new URL("./jonesNativeStartup.ts", import.meta.url).href;
    const secondary =
      "const m = await import(" +
      JSON.stringify(moduleUrl) +
      "); m.holdJonesDesktopNativeWriterFence(" +
      JSON.stringify(input) +
      "); process.stdout.write('forwarding-admitted');";
    const script = [
      "const m = await import(" + JSON.stringify(moduleUrl) + ");",
      "const cp = await import('node:child_process');",
      "m.holdJonesDesktopNativeWriterFence(" + JSON.stringify(input) + ");",
      "const owner = m.currentJonesDesktopOwner()(); owner.assertCurrent();",
      // Packaged boot.cjs and main.cjs bundle separate copies; main must read boot's owner.
      "const main = await import(" + JSON.stringify(moduleUrl + "?bundle=main") + ");",
      "const mainOwner = main.currentJonesDesktopOwner();",
      "if (main === m || mainOwner !== m.currentJonesDesktopOwner() || mainOwner() !== owner)",
      "  throw new Error('Main bundle copy lost the desktop owner');",
      "const secondary = cp.spawnSync(process.execPath, ['--input-type=module', '-e', " +
        JSON.stringify(secondary) +
        "], { encoding: 'utf8', timeout: 10000 });",
      "if (secondary.status !== 0 || secondary.stdout !== 'forwarding-admitted') throw new Error(secondary.stderr);",
      "const contender = cp.spawnSync(process.execPath, ['--input-type=module', '-e', " +
        JSON.stringify(secondary + " m.currentJonesDesktopOwner()();") +
        "], { encoding: 'utf8', timeout: 10000 });",
      "if (contender.status === 0) throw new Error('Competing primary acquired ownership');",
      "owner.assertCurrent();",
    ].join("\n");
    const result = await spawnAsync(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 25000,
      maxBuffer: 1024 * 1024,
    });
    expect(result.status, result.stderr).toBe(0);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
    await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("rechecks exactly once after settlement and never repeats another refusal", () => {
  const transactionId = "c".repeat(64);
  let admissions = 0;
  const settled: string[] = [];
  const admit = () => {
    admissions++;
    if (admissions === 1)
      throw new JonesNativeStartupRefusal("transaction-settleable", "interrupted", transactionId);
    return undefined;
  };
  expect(recoverJonesNativeStartup(admit, (id) => settled.push(id))).toBeUndefined();
  expect(admissions).toBe(2);
  expect(settled).toEqual([transactionId]);
  admissions = 0;
  expect(() =>
    recoverJonesNativeStartup(
      () => {
        admissions++;
        throw new JonesNativeStartupRefusal(
          "transaction-settleable",
          "still interrupted",
          transactionId,
        );
      },
      (id) => settled.push(id),
    ),
  ).toThrow("still interrupted");
  expect(admissions).toBe(2);
  expect(settled).toEqual([transactionId, transactionId]);
});

const refusalCodes = [
  "transaction-unsettled",
  "transaction-settleable",
  "unstarted-activation",
  "trial-permit-mismatch",
  "generation-changed",
  "ownership-unknown",
  "paths-differ",
  "lease-lost",
  "writer-mismatch",
  "foreign-state",
] as const;

it.each(refusalCodes)("reports %s before stderr and exit without opening state", (code) => {
  const transactionId = "c".repeat(64);
  const calls: string[] = [];
  const failure = new JonesNativeStartupRefusal(
    code,
    "native failure\n" + "x".repeat(2000),
    transactionId,
  );
  reportJonesNativeStartupRefusal(failure, {
    showErrorBox: (title, content) => {
      expect(title).not.toBe("");
      expect(content).toContain(code);
      expect(content).toContain(transactionId);
      expect(content).toContain("docs/user/updating.md#if-an-update-fails");
      calls.push("dialog");
    },
    writeStderr: (line) => {
      expect(line).toMatch(/^Jones Code refused native startup: /);
      expect(line.length).toBeLessThan(600);
      expect(line.split("\n")).toHaveLength(2);
      calls.push("stderr");
    },
    exit: (status) => {
      expect(status).toBe(1);
      calls.push("exit");
    },
  });
  expect(calls).toEqual(["dialog", "stderr", "exit"]);
  // The helper gets one try at refusals that can hide an unchanged install; its own refusal
  // replaces the code's message only where startup had promised a settlement.
  let attempts = 0;
  expect(() =>
    recoverJonesNativeStartup(
      () => {
        throw failure;
      },
      () => {
        attempts++;
        throw new Error("not proved");
      },
    ),
  ).toThrow(code === "transaction-settleable" ? "not proved" : failure);
  const provable = [
    "transaction-settleable",
    "transaction-unsettled",
    "unstarted-activation",
    "ownership-unknown",
  ];
  expect(attempts).toBe(provable.includes(code) ? 1 : 0);
});

it("exits even if both refusal output channels fail", () => {
  const calls: string[] = [];
  reportJonesNativeStartupRefusal(new Error("unknown"), {
    showErrorBox: () => {
      calls.push("dialog");
      throw new Error("unavailable dialog");
    },
    writeStderr: () => {
      calls.push("stderr");
      throw new Error("closed stderr");
    },
    exit: (code) => {
      expect(code).toBe(1);
      calls.push("exit");
    },
  });
  expect(calls).toEqual(["dialog", "stderr", "exit"]);
});

async function settlementFixture(body: (home: string) => Promise<void>) {
  // The helper refuses an app below a folder named tmp.
  const parent = await resolveFixtureParent();
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "startup-settle-"));
  let failure: unknown;
  try {
    const home = await NodeFSP.realpath(root);
    await NodeFSP.mkdir(NodePath.join(home, "runtime", "jones-updates"), {
      recursive: true,
      mode: 0o700,
    });
    await body(home);
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      await NodeFSP.rm(root, { recursive: true, force: true });
      await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } catch (cleanup) {
      if (failure === undefined) throw cleanup;
      // oxlint-disable-next-line eslint/preserve-caught-error -- The primary failure is the cause; the cleanup error stays in the aggregate.
      throw new AggregateError([failure, cleanup], "Startup fixture failed before cleanup", {
        cause: failure,
      });
    }
  }
}

async function interruptedStartupFixture(
  phase: string,
  body: (fixture: {
    home: string;
    directory: string;
    journal: string;
    transactionId: string;
    run: (script: string, lockHeld?: boolean) => Promise<AsyncSpawnResult>;
  }) => Promise<void>,
  bundleIdentifier = "test.jones.bootstrap",
) {
  await settlementFixture(async (home) => {
    const profile = NodePath.join(home, "profile");
    const databasePath = NodePath.join(home, "userdata", "statev2.sqlite");
    await NodeFSP.mkdir(profile);
    await NodeFSP.mkdir(NodePath.dirname(databasePath));
    await NodeFSP.writeFile(databasePath, "opaque application state");
    const appPath = NodePath.join(home, "Jones Code.app");
    const executablePath = NodePath.join(appPath, "Contents", "MacOS", "Jones");
    const expected = {
      protocol: 1,
      owner: "desktop",
      generation: "previous",
      transactionId: "bootstrap",
      home,
      databasePath,
      profile,
      appPath,
      executablePath,
      bundleIdentifier,
      environmentId: "fixture",
      version: "fixture",
      sourceSha: "a".repeat(40),
      sourceTree: "b".repeat(40),
    };
    const resources = NodePath.join(appPath, "Contents", "Resources");
    await NodeFSP.mkdir(resources, { recursive: true });
    await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
    await NodeFSP.writeFile(executablePath, "fixture executable");
    await NodeFSP.writeFile(
      NodePath.join(appPath, "Contents", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
        "<key>CFBundleExecutable</key><string>Jones</string>" +
        "<key>CFBundleShortVersionString</key><string>fixture</string>" +
        `<key>CFBundleIdentifier</key><string>${bundleIdentifier}</string></dict></plist>`,
    );
    const metadata = Buffer.from(
      JSON.stringify({
        version: expected.version,
        jonesSource: {
          repository: "Jones-Systems/Jones-Code",
          sha: expected.sourceSha,
          tree: expected.sourceTree,
        },
      }),
    );
    const header = Buffer.from(
      JSON.stringify({ files: { "package.json": { offset: "0", size: metadata.length } } }),
    );
    const prefix = Buffer.alloc(16);
    [4, header.length + 8, header.length + 4, header.length].forEach((value, index) =>
      prefix.writeUInt32LE(value, index * 4),
    );
    await NodeFSP.writeFile(
      NodePath.join(resources, "app.asar"),
      Buffer.concat([prefix, header, metadata]),
    );
    await NodeFSP.writeFile(
      NodePath.join(home, "runtime", "jones-active-install.json"),
      JSON.stringify(expected),
      { mode: 0o600 },
    );
    const transactionId = "c".repeat(64);
    const directory = NodePath.join(
      home,
      "runtime",
      "jones-updates",
      "transactions",
      transactionId,
    );
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const intent = {
      protocol: 1,
      transactionId,
      expected,
      staged: { handle: "d".repeat(64) },
      continuationReceipt: NodePath.join(directory, "continuation.json"),
      processes: [{ pid: 42, role: "main" }],
      listener: "fixture-listener",
    };
    await NodeFSP.writeFile(NodePath.join(directory, "intent.json"), JSON.stringify(intent));
    const journal = NodePath.join(directory, "journal.json");
    if (phase !== "intent-only")
      await NodeFSP.writeFile(journal, JSON.stringify({ intent, phase }));
    const env = {
      HOME: home,
      PATH: "/usr/bin:/bin",
      TMPDIR: home,
      T3CODE_HOME: home,
      T3CODE_DESKTOP_USER_DATA_DIR: profile,
    };
    const input = {
      platform: nativePlatform,
      env,
      homeDirectory: home,
      appDataDirectory: home,
      version: expected.version,
      metadata: {
        name: "t3code",
        jonesSource: {
          repository: "Jones-Systems/Jones-Code",
          sha: expected.sourceSha,
          tree: expected.sourceTree,
        },
      },
    };
    const prelude = `
      import assert from 'node:assert/strict';
      const fs = process.getBuiltinModule('node:fs');
      const sqlite = process.getBuiltinModule('node:sqlite');
      const protectedPaths = ${JSON.stringify([NodePath.dirname(databasePath), profile])};
      const opened = [];
      function guard(path) {
        if (protectedPaths.some(root => String(path) === root || String(path).startsWith(root + '/'))) {
          opened.push(String(path));
          throw new Error('Application state opened before admission');
        }
      }
      const open = fs.openSync;
      fs.openSync = (path, ...args) => { guard(path); return open(path, ...args); };
      const Database = sqlite.DatabaseSync;
      sqlite.DatabaseSync = class extends Database {
        constructor(path, ...args) { guard(path); super(path, ...args); }
      };
      process.getBuiltinModule('node:module').syncBuiltinESMExports();
      const m = await import(${JSON.stringify(new URL("./jonesNativeStartup.ts", import.meta.url).href)});
      const input = ${JSON.stringify(input)};
    `;
    const run = (script: string, lockHeld = false) => {
      const args = ["--input-type=module", "-e", prelude + script];
      if (lockHeld) {
        const holder = String.raw`
import fcntl, subprocess, sys
with open(sys.argv[1], 'x+') as lock:
    lock.write('jones-activation-lock-v1\n')
    lock.flush()
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    result = subprocess.run(sys.argv[2:], timeout=12)
raise SystemExit(result.returncode)
`;
        return spawnAsync(
          "/usr/bin/python3",
          [
            "-c",
            holder,
            NodePath.join(home, "runtime", "jones-activation.lock"),
            process.execPath,
            ...args,
          ],
          { env, timeout: 15000, maxBuffer: 65536 },
        );
      }
      return spawnAsync(process.execPath, args, {
        env,
        timeout: 15000,
        maxBuffer: 65536,
      });
    };
    await body({ home, directory, journal, transactionId, run });
    expect(await NodeFSP.readFile(databasePath, "utf8")).toBe("opaque application state");
    expect(await NodeFSP.readdir(NodePath.dirname(databasePath))).toEqual(["statev2.sqlite"]);
    expect(await NodeFSP.readdir(profile)).toEqual([]);
  });
}

it
  .skipIf(nativePlatform !== "darwin")
  .concurrent.each(["intent", "preparing", "quiescent", "intent-only"])(
  "joins the real startup fence and default embedded helper for interrupted %s",
  async (phase) =>
    interruptedStartupFixture(phase, async ({ home, journal, run }) => {
      const result = await run(`
        m.holdJonesDesktopNativeWriterFence(input);
        assert.equal(typeof m.currentJonesDesktopOwner(), 'function');
        const journal = ${JSON.stringify(journal)};
        const before = fs.readFileSync(journal, 'utf8');
        const info = fs.statSync(journal, { bigint: true });
        m.holdJonesDesktopNativeWriterFence(input);
        assert.equal(typeof m.currentJonesDesktopOwner(), 'function');
        assert.equal(fs.readFileSync(journal, 'utf8'), before);
        assert.equal(fs.statSync(journal, { bigint: true }).ino, info.ino);
        assert.equal(fs.statSync(journal, { bigint: true }).mtimeNs, info.mtimeNs);
        assert.deepEqual(opened, []);
        process.stdout.write('admitted-twice');
      `);
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("admitted-twice");
      expect(JSON.parse(await NodeFSP.readFile(journal, "utf8"))).toMatchObject({
        phase: "rolled-back",
        legacySettlement: {
          settledBy: "startup",
          basis: phase === "intent-only" ? "unstarted-activation" : "interrupted-preparation",
        },
      });
      const hash = NodeCrypto.createHash("sha256").update(jonesNativeHelperSource).digest("hex");
      expect(
        await NodeFSP.readFile(
          NodePath.join(home, "runtime", "jones-updates", "activate-v1-" + hash + ".py"),
          "utf8",
        ),
      ).toBe(jonesNativeHelperSource);
    }),
);

it
  .skipIf(nativePlatform !== "darwin")
  .concurrent.each(["blocked", "pair-present", "activation-lock-held"])(
  "reports a real startup refusal for %s without opening application state",
  async (fault) =>
    interruptedStartupFixture(
      fault === "blocked" ? "blocked" : "preparing",
      async ({ directory, journal, transactionId, run }) => {
        if (fault === "pair-present") {
          await NodeFSP.mkdir(NodePath.join(directory, "previous-pair"));
          await NodeFSP.writeFile(NodePath.join(directory, "previous-pair", "pair.json"), "{}");
        }
        const before = await NodeFSP.readFile(journal, "utf8");
        const result = await run(
          `
          let failure;
          try { m.holdJonesDesktopNativeWriterFence(input); } catch (cause) { failure = cause; }
          assert.ok(failure, 'Unsafe startup admitted');
          assert.deepEqual(opened, []);
          const calls = [];
          m.reportJonesNativeStartupRefusal(failure, {
            showErrorBox: (title, content) => calls.push({ type: 'dialog', title, content }),
            writeStderr: line => calls.push({ type: 'stderr', line }),
            exit: code => { calls.push({ type: 'exit', code }); process.exitCode = code; },
          });
          process.stdout.write(JSON.stringify({ code: failure.code, transactionId: failure.transactionId, message: failure.message, calls }));
          `,
          fault === "activation-lock-held",
        );
        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status, result.stderr).toBe(1);
        const refusal = JSON.parse(result.stdout);
        const code =
          fault === "activation-lock-held" ? "transaction-settleable" : "transaction-unsettled";
        expect(refusal).toMatchObject({ code, transactionId });
        if (fault === "activation-lock-held")
          expect(refusal.message).toBe("Native startup settlement refused: activation-running");
        expect(refusal.calls.map((call: { type: string }) => call.type)).toEqual([
          "dialog",
          "stderr",
          "exit",
        ]);
        expect(refusal.calls[0]).toMatchObject({ title: "Jones Code could not start safely" });
        expect(refusal.calls[0].content).toBe(
          "Startup refused (" +
            code +
            ").\nTransaction: " +
            transactionId +
            "\nRecovery help: https://github.com/Jones-Systems/Jones-Code/blob/main/docs/user/updating.md#if-an-update-fails",
        );
        expect(refusal.calls[1].line).toBe(
          "Jones Code refused native startup: " + refusal.message + "\n",
        );
        expect(refusal.calls[2]).toEqual({ type: "exit", code: 1 });
        expect(await NodeFSP.readFile(journal, "utf8")).toBe(before);
      },
    ),
);

it.skipIf(nativePlatform !== "darwin").concurrent(
  "retains interrupted bootstrap state when production signature verification refuses",
  async () =>
    interruptedStartupFixture(
      "preparing",
      async ({ journal, run }) => {
        const before = await NodeFSP.readFile(journal, "utf8");
        const result = await run(`
          assert.throws(
            () => m.holdJonesDesktopNativeWriterFence(input),
            /Native startup settlement refused: transaction-unsettled/,
          );
          assert.equal(m.currentJonesDesktopOwner(), undefined);
          assert.deepEqual(opened, []);
        `);
        expect(result.status, result.stderr).toBe(0);
        expect(await NodeFSP.readFile(journal, "utf8")).toBe(before);
      },
      "com.jonessystems.jonescode",
    ),
);

it.skipIf(nativePlatform !== "darwin").concurrent(
  "allows interrupted startup to finish after slow production signing checks",
  async () =>
    interruptedStartupFixture(
      "preparing",
      async ({ home, journal, transactionId, run }) => {
        const verifier = String.raw`
import runpy, subprocess, sys
from types import SimpleNamespace

budget = int(sys.argv[1])
sys.argv = sys.argv[2:]
commands = ['/usr/bin/codesign', '/usr/bin/xcrun', '/usr/sbin/spctl']
elapsed = 0
def slow_signing(command, **options):
    global elapsed
    assert command[0] == commands.pop(0)
    assert options['timeout'] >= 119
    elapsed += 119_000
    if elapsed >= budget:
        raise subprocess.TimeoutExpired(command, budget / 1000)
    return SimpleNamespace(returncode=0)

subprocess.run = slow_signing
try:
    runpy.run_path(sys.argv[0], run_name='__main__')
finally:
    assert not commands
`;
        const result = await run(`
          const { spawnSync } = process.getBuiltinModule('node:child_process');
          m.settleInterruptedJonesActivation(
            { home: ${JSON.stringify(home)}, transactionId: ${JSON.stringify(transactionId)}, env: input.env },
            (command, args, options) => spawnSync(
              command, ['-c', ${JSON.stringify(verifier)}, String(options.timeout), ...args], options,
            ),
          );
          m.holdJonesDesktopNativeWriterFence(input);
          assert.equal(typeof m.currentJonesDesktopOwner(), 'function');
          assert.deepEqual(opened, []);
        `);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(await NodeFSP.readFile(journal, "utf8"))).toMatchObject({
          phase: "rolled-back",
          legacySettlement: { basis: "interrupted-preparation" },
        });
      },
      "com.jonessystems.jonescode",
    ),
);

// The helper's settlement needs nothing from macOS, so other computers only change its platform name.
const asMac =
  "import runpy, shutil, sqlite3, subprocess, sys, uuid; sys.platform = 'darwin'; " +
  "sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')";
const helperPlatform =
  nativePlatform === "darwin"
    ? ""
    : `
  const childProcess = process.getBuiltinModule('node:child_process');
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) =>
    spawnSync(command, ['-c', ${JSON.stringify(asMac)}, ...args], options);
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
`;
const startApp =
  helperPlatform +
  `
  m.holdJonesDesktopNativeWriterFence({ ...input, platform: 'darwin' });
  assert.equal(typeof m.currentJonesDesktopOwner(), 'function');
  assert.deepEqual(opened, []);
`;

/** What the update helper leaves when the power goes out in the middle of a write. */
async function leaveScraps(directory: string) {
  await NodeFSP.writeFile(NodePath.join(directory, "journal.json." + "a".repeat(32)), '{"phase":');
  const inside = NodePath.join(directory, ".jones-recovery-probe-x1y2z3");
  await NodeFSP.mkdir(inside, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(inside, "source"), "probe");
  await NodeFSP.mkdir(NodePath.join(directory, "..", ".jones-recovery-probe-root12"));
}

async function scraps(directory: string) {
  const names = await NodeFSP.readdir(NodePath.dirname(directory), { recursive: true });
  return names.filter((name) => /\.json\.[0-9a-f]{32}$|\.jones-recovery-probe-/.test(name));
}

it.concurrent("clears writes that were cut short, but not while only looking and nothing else", async () =>
  interruptedStartupFixture("intent", async ({ home, directory }) => {
    const helper = NodePath.join(home, "helper.py");
    await NodeFSP.writeFile(helper, jonesNativeHelperSource);
    const manifest = NodePath.join(home, "runtime", "jones-active-install.json");
    const doctor = async (...flags: readonly string[]) => {
      const args = ["-c", asMac, helper, "--manifest", manifest, "--install-doctor", ...flags];
      const result = await spawnAsync("/usr/bin/python3", args);
      expect(result.status, result.stderr).toBe(0);
    };
    await leaveScraps(directory);
    const notes = "my-notes.json." + "a".repeat(32);
    await NodeFSP.writeFile(NodePath.join(directory, notes), "mine");
    const staging = NodePath.join(home, "runtime", "jones-updates", "staging");
    const download = `${"a".repeat(40)}-${"b".repeat(64)}.json.${"c".repeat(32)}`;
    await NodeFSP.mkdir(staging, { mode: 0o700 });
    for (const name of [download, notes])
      await NodeFSP.writeFile(NodePath.join(staging, name), '{"schema":');
    await NodeFSP.link(manifest, `${manifest}.${"c".repeat(32)}`);
    const updates = NodePath.join(home, "runtime", "jones-updates");
    const aside = NodePath.join(updates, "retired-preparations", "d".repeat(64));
    await NodeFSP.mkdir(aside, { recursive: true, mode: 0o700 });
    for (const name of ["preparation-retirement-receipt.json." + "c".repeat(32), notes])
      await NodeFSP.writeFile(NodePath.join(aside, name), '{"protocol":');
    const left = await scraps(directory);
    await doctor();
    expect(await scraps(directory)).toEqual(left);
    expect((await NodeFSP.lstat(manifest)).nlink).toBe(2);
    await doctor("--fix");
    expect(await scraps(directory)).toEqual([NodePath.join(NodePath.basename(directory), notes)]);
    expect(await NodeFSP.readdir(staging)).toEqual([notes]);
    expect(await NodeFSP.readdir(aside)).toEqual([notes]);
    expect((await NodeFSP.lstat(manifest)).nlink).toBe(1);
    const unknown = NodePath.join(directory, ".jones-recovery-probe-x1y2z3");
    await NodeFSP.mkdir(unknown);
    await NodeFSP.writeFile(NodePath.join(unknown, "source"), "");
    await NodeFSP.writeFile(NodePath.join(unknown, "mine"), "");
    await doctor("--fix");
    expect((await NodeFSP.readdir(unknown)).sort()).toEqual(["mine", "source"]);
  }));

it.concurrent.each(["finished", "only begun"])(
  "starts beside writes that were cut short when the update was %s",
  async (update) =>
    interruptedStartupFixture("intent", async ({ directory, journal, run }) => {
      const intent = JSON.parse(
        await NodeFSP.readFile(NodePath.join(directory, "intent.json"), "utf8"),
      );
      if (update === "finished")
        await NodeFSP.writeFile(journal, JSON.stringify({ intent, phase: "rolled-back" }));
      else
        for (const path of [journal, NodePath.join(directory, "intent.json")])
          await NodeFSP.rm(path);
      await leaveScraps(directory);
      // Every record the helper writes this way, by the helper's own list.
      const records = await readUpdateRecords();
      for (const record of records)
        await NodeFSP.writeFile(NodePath.join(directory, `${record}.${"c".repeat(32)}`), "");
      const result = await run(startApp);
      expect(result.status, result.stderr).toBe(0);
    }),
);

it.concurrent.each(["beside it", "in its folder"])(
  "does not start with a file %s that only looks like a write that was cut short",
  async (where) =>
    interruptedStartupFixture("intent", async ({ directory, journal, run }) => {
      for (const path of [journal, NodePath.join(directory, "intent.json")]) await NodeFSP.rm(path);
      const folder = where === "beside it" ? NodePath.dirname(directory) : directory;
      await NodeFSP.writeFile(NodePath.join(folder, "my-notes.json." + "a".repeat(32)), "mine");
      const result = await run(startApp);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Unknown native transaction requires reconciliation.");
    }),
);

it.concurrent.each([
  { phase: "intent-only", scrap: false },
  { phase: "intent", scrap: false },
  { phase: "preparing", scrap: false },
  { phase: "quiescent", scrap: false },
  { phase: "intent-only", scrap: true },
  { phase: "quiescent", scrap: true },
])(
  "starts again after a Clone update was cut off in $phase (in the middle of a write: $scrap)",
  async ({ phase, scrap }) =>
    interruptedStartupFixture(phase, async ({ directory, journal, run }) => {
      if (scrap) await leaveScraps(directory);
      const pair = NodePath.join(directory, "previous-pair");
      if (scrap && phase === "quiescent") {
        await NodeFSP.mkdir(pair, { mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(pair, "pair.json." + "b".repeat(32)), "");
      }
      const path = NodePath.join(directory, "intent.json");
      const intent = {
        ...JSON.parse(await NodeFSP.readFile(path, "utf8")),
        stateRecovery: "clone-required",
      };
      await NodeFSP.writeFile(path, JSON.stringify(intent));
      if (phase !== "intent-only")
        await NodeFSP.writeFile(journal, JSON.stringify({ intent, phase }));
      const result = await run(startApp);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(await NodeFSP.readFile(journal, "utf8")).phase).toBe("rolled-back");
      expect(await scraps(directory)).toEqual([]);
    }),
);

it.concurrent.each([
  "prepare-intent.json",
  "prepare-dispatched.json",
  "a write that was cut short",
  "another Jones Code is open",
])("handles an app that stopped while preparing an update: %s", async (last) =>
  interruptedStartupFixture("intent-only", async ({ home, directory, transactionId, run }) => {
    await NodeFSP.rm(NodePath.join(directory, "intent.json"));
    const updates = NodePath.join(home, "runtime", "jones-updates");
    const active = JSON.parse(
      await NodeFSP.readFile(NodePath.join(home, "runtime", "jones-active-install.json"), "utf8"),
    );
    const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
    const write = async (path: string, value: unknown) => {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(path, JSON.stringify(value), { mode: 0o600 });
    };
    const stagedHandle = "d".repeat(64);
    const selectionPath = NodePath.join(
      updates,
      "staging",
      active.sourceSha + "-" + transactionId + ".json",
    );
    const selection = {
      schema: 1,
      source: "jones-actions",
      home,
      profile: active.profile,
      currentVersion: active.version,
      installedSource: active.sourceSha,
      active,
      app: { handle: stagedHandle },
    };
    await write(selectionPath, selection);
    const selectionSha256 = hash(JSON.stringify(selection));
    await write(
      NodePath.join(
        updates,
        "attempt-selections",
        hash(selectionPath + "\n" + selectionSha256) + ".json",
      ),
      {
        protocol: 1,
        transactionId,
        stagedHandle,
        selectionPath,
        selectionSha256,
        expected: active,
      },
    );
    const claim = {
      protocol: 1,
      preparationClaimProtocol: 3,
      stagedHandle,
      transactionId,
      selectionPath,
      selectionSha256,
      home,
      databasePath: active.databasePath,
      profile: active.profile,
      environmentId: active.environmentId,
    };
    await write(NodePath.join(directory, "prepare-intent.json"), claim);
    if (last === "prepare-dispatched.json") await write(NodePath.join(directory, last), claim);
    if (last === "a write that was cut short") await leaveScraps(directory);
    const lease = NodePath.join(home, "runtime", "jones-desktop-owner.sqlite");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const owner = new DatabaseSync(lease);
    owner.exec("CREATE TABLE owner (id)");
    if (last === "another Jones Code is open") {
      try {
        owner.exec("BEGIN EXCLUSIVE");
        const result = await run(startApp);
        expect(result.stderr).toContain("Unknown native transaction requires reconciliation.");
        expect(result.status).toBe(1);
        expect(await NodeFSP.readdir(directory)).toEqual(["prepare-intent.json"]);
      } finally {
        owner.close();
      }
      return;
    }
    owner.close();
    // Each time the helper runs, another Jones Code tries to become the one that is open.
    const result = await run(`
        const childProcesses = process.getBuiltinModule('node:child_process');
        const canOpenAnother = () => childProcesses.execFileSync(process.execPath, ['-e', \`
          const { DatabaseSync } = require('node:sqlite');
          const other = new DatabaseSync(process.argv[1]);
          try { other.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE'); console.log('yes'); }
          catch { console.log('no'); }
        \`, ${JSON.stringify(lease)}], { encoding: 'utf8' }).trim();
        const answers = [];
        const runHelper = childProcesses.spawnSync;
        childProcesses.spawnSync = (...args) => { answers.push(canOpenAnother()); return runHelper(...args); };
        process.getBuiltinModule('node:module').syncBuiltinESMExports();
        ${startApp}
        assert.deepEqual(answers, ['no', 'no', 'no']);
        assert.equal(canOpenAnother(), 'yes');
      `);
    expect(result.status, result.stderr).toBe(0);
    await expect(NodeFSP.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await NodeFSP.readdir(NodePath.join(updates, "retired-preparations", transactionId)),
    ).toContain("prepare-intent.json");
    expect(await scraps(directory)).toEqual([]);
  }),
);

it.concurrent("materializes the current embedded helper exclusively and bounds its exact invocation", async () =>
  settlementFixture(async (home) => {
    const transactionId = "c".repeat(64);
    const env = { FIXTURE: "yes" };
    const hash = NodeCrypto.createHash("sha256").update(jonesNativeHelperSource).digest("hex");
    const helper = NodePath.join(home, "runtime", "jones-updates", "activate-v1-" + hash + ".py");
    let attempts = 0;
    const run = (
      command: string,
      args: readonly string[],
      options: NodeChildProcess.SpawnSyncOptionsWithStringEncoding,
    ) => {
      attempts++;
      expect(command).toBe("/usr/bin/python3");
      expect(args).toEqual([
        helper,
        "--manifest",
        NodePath.join(home, "runtime", "jones-active-install.json"),
        "--settle-interrupted-activation",
        transactionId,
      ]);
      expect(options).toMatchObject({ env, encoding: "utf8", timeout: 370_000, maxBuffer: 65536 });
      return { status: 0, signal: null, stdout: '{"protocol":1,"status":"settled"}' };
    };
    settleInterruptedJonesActivation({ home, transactionId, env }, run);
    expect(await NodeFSP.readFile(helper, "utf8")).toBe(jonesNativeHelperSource);
    const inode = (await NodeFSP.lstat(helper)).ino;
    expect((await NodeFSP.lstat(helper)).mode & 0o777).toBe(0o700);
    settleInterruptedJonesActivation({ home, transactionId, env }, run);
    expect((await NodeFSP.lstat(helper)).ino).toBe(inode);
    expect(attempts).toBe(2);
    // The app was stopped just after it finished this file, or an older one while it wrote it.
    await NodeFSP.link(helper, `${helper}.${"a".repeat(32)}`);
    settleInterruptedJonesActivation({ home, transactionId, env }, run);
    expect(await NodeFSP.readdir(NodePath.dirname(helper))).toEqual([NodePath.basename(helper)]);
    await NodeFSP.writeFile(helper, jonesNativeHelperSource.slice(0, 4096));
    settleInterruptedJonesActivation({ home, transactionId, env }, run);
    expect(await NodeFSP.readFile(helper, "utf8")).toBe(jonesNativeHelperSource);
    attempts = 2;
    await NodeFSP.writeFile(helper, "foreign helper");
    expect(() => settleInterruptedJonesActivation({ home, transactionId, env }, run)).toThrow(
      "differs",
    );
    expect(await NodeFSP.readFile(helper, "utf8")).toBe("foreign helper");
    expect(attempts).toBe(2);
    await NodeFSP.unlink(helper);
    await NodeFSP.symlink(NodePath.join(home, "absent"), helper);
    expect(() => settleInterruptedJonesActivation({ home, transactionId, env }, run)).toThrow();
    expect((await NodeFSP.lstat(helper)).isSymbolicLink()).toBe(true);
    expect(attempts).toBe(2);
  }));

it.concurrent("refuses busy, uncertain, malformed and unsuccessful helper evidence without another fence check", async () =>
  settlementFixture(async (home) => {
    const transactionId = "c".repeat(64);
    const results = [
      {
        status: 0,
        signal: null,
        stdout: '{"protocol":1,"status":"refused","reason":"activation-running"}',
      },
      { status: 0, signal: null, stdout: '{"protocol":1,"status":"uncertain"}' },
      { status: 0, signal: null, stdout: '{"protocol":2,"status":"settled"}' },
      { status: 0, signal: null, stdout: '{"protocol":1,"status":"settled","extra":true}' },
      { status: 0, signal: null, stdout: '{"protocol":1,"status":"settled","reason":3}' },
      { status: 0, signal: null, stdout: "not JSON" },
      { status: 1, signal: null, stdout: '{"protocol":1,"status":"settled"}' },
      { status: null, signal: "SIGTERM" as const, stdout: "", error: new Error("timeout") },
      { status: null, signal: null, stdout: "", error: new Error("spawn failed") },
    ];
    for (const result of results) {
      let admissions = 0,
        attempts = 0;
      expect(() =>
        recoverJonesNativeStartup(
          () => {
            admissions++;
            throw new JonesNativeStartupRefusal(
              "transaction-settleable",
              "interrupted",
              transactionId,
            );
          },
          (id) =>
            settleInterruptedJonesActivation({ home, transactionId: id, env: {} }, () => {
              attempts++;
              return result;
            }),
        ),
      ).toThrow();
      expect(admissions).toBe(1);
      expect(attempts).toBe(1);
    }
    const env = { T3CODE_JONES_TRIAL_DESCRIPTOR: "trial" };
    let attempts = 0;
    expect(() =>
      settleInterruptedJonesActivation({ home, transactionId, env }, () => {
        attempts++;
        return results[0]!;
      }),
    ).toThrow("ownership");
    expect(attempts).toBe(0);
  }));

it("allows unbundled absolute boot.cjs launches without an app-root package", () => {
  for (const code of ["ENOENT", "ENOTDIR"]) {
    const missing = () => {
      throw Object.assign(new Error("missing"), { code });
    };
    expect(readDesktopPackageMetadata({ isPackaged: false, readPackage: missing })).toEqual({});
    expect(() => readDesktopPackageMetadata({ isPackaged: true, readPackage: missing })).toThrow(
      "missing",
    );
  }
  for (const isPackaged of [false, true]) {
    expect(() =>
      readDesktopPackageMetadata({ isPackaged, readPackage: () => "{invalid" }),
    ).toThrow();
    expect(() =>
      readDesktopPackageMetadata({
        isPackaged,
        readPackage: () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      }),
    ).toThrow("denied");
  }
});
