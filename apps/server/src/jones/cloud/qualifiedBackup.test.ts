/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// These synthetic recovery fixtures check native file identities and durability operations.
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  copyQualifiedBackupFile,
  discardQualifiedSnapshotStaging,
  QUALIFIED_STARTUP_STATE_FILES,
  removeQualifiedRecoveryPayload,
  preflightQualifiedBackup,
  readQualifiedBackupReceipt,
  retainQualifiedAdvancedState,
  retainQualifiedAdvancedStateThroughCleanup,
  restoreQualifiedBackupFile,
  writeQualifiedBackupReceipt,
  type QualifiedBackupAdapter,
} from "./qualifiedBackup.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

async function fixture(body: (base: string, database: string) => Promise<void>) {
  const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-backup-test-"));
  try {
    await NodeFSP.mkdir(NodePath.join(base, "userdata"), { mode: 0o700 });
    await NodeFSP.mkdir(NodePath.join(base, "runtime"), { mode: 0o700 });
    const database = NodePath.join(base, "userdata", "statev2.sqlite");
    await NodeFSP.writeFile(database, "before-database", { mode: 0o600 });
    await body(base, database);
  } finally {
    await NodeFSP.rm(base, { recursive: true, force: true });
  }
}

const unsupported = () =>
  Object.assign(new Error("synthetic clone unsupported"), { code: "ENOTSUP" });

it("forces clone for the database and records copy fallback only on an unsupported filesystem", async () => {
  await fixture(async (base, database) => {
    const flags: number[] = [];
    const clone: QualifiedBackupAdapter = {
      availableBytes: async () => 2 * 1024 * 1024,
      copyFile: async (source, target, flag) => {
        flags.push(flag);
        await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
      },
    };
    const cloned = NodePath.join(base, "cloned");
    assert.deepEqual(await copyQualifiedBackupFile(database, cloned, clone), {
      method: "clone",
      bytes: 15,
    });
    assert.equal(
      flags[0]! & NodeFS.constants.COPYFILE_FICLONE_FORCE,
      NodeFS.constants.COPYFILE_FICLONE_FORCE,
    );
    assert.equal(await NodeFSP.readFile(cloned, "utf8"), "before-database");
    const copied = NodePath.join(base, "copied");
    const fallback: QualifiedBackupAdapter = {
      ...clone,
      copyFile: async (source, target, flag) => {
        flags.push(flag);
        if (flag & NodeFS.constants.COPYFILE_FICLONE_FORCE) throw unsupported();
        await NodeFSP.copyFile(source, target, flag);
      },
    };
    assert.deepEqual(await copyQualifiedBackupFile(database, copied, fallback), {
      method: "copy",
      bytes: 15,
    });
    assert.equal(await NodeFSP.readFile(copied, "utf8"), "before-database");
    assert.equal(flags.at(-1), NodeFS.constants.COPYFILE_EXCL);
  });
});

it("admits a low-space clone and refuses insufficient copy capacity before touching database state", async () => {
  await fixture(async (base, database) => {
    await NodeFSP.truncate(database, 32 * 1024 * 1024);
    const before = await NodeFSP.stat(database);
    const clone: QualifiedBackupAdapter = {
      availableBytes: async () => 2 * 1024 * 1024,
      copyFile: async (source, target, flag) => {
        assert.notEqual(source, database);
        assert.equal(
          flag & NodeFS.constants.COPYFILE_FICLONE_FORCE,
          NodeFS.constants.COPYFILE_FICLONE_FORCE,
        );
        await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
      },
    };
    assert.deepEqual(await preflightQualifiedBackup(base, database, clone), {
      method: "clone",
      bytes: before.size,
    });
    await NodeAssert.rejects(
      preflightQualifiedBackup(base, database, {
        ...clone,
        copyFile: async () => {
          throw unsupported();
        },
      }),
      /recovery-capacity/,
    );
    const after = await NodeFSP.stat(database);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
  });
});

it("preserves unexpected clone failures rather than silently copying", async () => {
  await fixture(async (base, database) => {
    const permission = Object.assign(new Error("synthetic permission"), { code: "EACCES" });
    let copies = 0;
    await NodeAssert.rejects(
      copyQualifiedBackupFile(database, NodePath.join(base, "target"), {
        availableBytes: async () => 100 * 1024 * 1024,
        copyFile: async () => {
          copies += 1;
          throw permission;
        },
      }),
      (cause) => cause === permission,
    );
    assert.equal(copies, 1);
  });
});

it("resumes journaled advanced-state renames without copying or capturing restored files again", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    const advanced = NodePath.join(backup, "advanced-state");
    await NodeFSP.mkdir(advanced, { recursive: true, mode: 0o700 });
    const settings = NodePath.join(base, "userdata", "settings.json");
    await NodeFSP.writeFile(database, "failed-trial-database");
    await NodeFSP.writeFile(`${database}-wal`, "failed-trial-wal");
    await NodeFSP.writeFile(settings, "failed-trial-settings");
    await NodeFSP.writeFile(NodePath.join(backup, "database"), "previous-database");
    const names = ["database", "database-wal", "settings.json"];
    const sources = [database, `${database}-wal`, settings];
    const entries = await Promise.all(
      sources.map(async (source, index) => {
        const stat = await NodeFSP.stat(source, { bigint: true });
        return { name: names[index], device: stat.dev.toString(), inode: stat.ino.toString() };
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(advanced, "rename-journal.json"),
      JSON.stringify(entries),
    );
    await NodeFSP.rename(database, NodePath.join(advanced, "database"));
    await NodeFSP.copyFile(NodePath.join(backup, "database"), database);
    await retainQualifiedAdvancedState(base, database, backup);
    for (const [index, name] of names.entries()) {
      const stat = await NodeFSP.stat(NodePath.join(advanced, name), { bigint: true });
      assert.equal(stat.ino.toString(), entries[index]!.inode);
    }
    assert.equal(await NodeFSP.readFile(database, "utf8"), "previous-database");
    assert.equal(
      await NodeFSP.readFile(NodePath.join(advanced, "database"), "utf8"),
      "failed-trial-database",
    );
    assert.deepEqual(
      JSON.parse(await NodeFSP.readFile(NodePath.join(advanced, "paired-settings.json"), "utf8")),
      ["settings.json"],
    );
    await retainQualifiedAdvancedState(base, database, backup);
    await restoreQualifiedBackupFile(NodePath.join(backup, "database"), database);
    assert.equal(await NodeFSP.readFile(database, "utf8"), "previous-database");
    assert.equal(
      await NodeFSP.readFile(NodePath.join(backup, "database"), "utf8"),
      "previous-database",
    );
    assert.deepEqual(
      (await NodeFSP.readdir(NodePath.dirname(database))).filter((name) =>
        name.includes(".restore-"),
      ),
      [],
    );
  });
});

it("holds unknown advanced-state effects and publishes a validated timing receipt", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    await NodeFSP.mkdir(NodePath.join(backup, "advanced-state"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(backup, "advanced-state", "database"), "unknown-owner");
    await NodeAssert.rejects(
      retainQualifiedAdvancedState(base, database, backup),
      /unknown prior effects/,
    );
    assert.equal(await NodeFSP.readFile(database, "utf8"), "before-database");
    const receipt = {
      protocol: 1 as const,
      updateId: "test-update",
      method: "clone" as const,
      bytes: 15,
      startedAt: "2026-10-10T12:00:00.000Z",
      completedAt: "2026-10-10T12:00:00.015Z",
      durationMs: 15,
    };
    await writeQualifiedBackupReceipt(backup, receipt);
    assert.deepEqual(await readQualifiedBackupReceipt(base, "test-update"), receipt);
    assert.equal(await readQualifiedBackupReceipt(base, "missing-update"), undefined);
    await NodeAssert.rejects(readQualifiedBackupReceipt(base, "../outside"), /identity/);
  });
});

it("finishes an interrupted completed restore buffer by rename and cleans only an owned partial buffer", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    await NodeFSP.mkdir(backup, { recursive: true, mode: 0o700 });
    const source = NodePath.join(backup, "database");
    await NodeFSP.writeFile(source, "previous-database");
    const identity = NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
    const temporary = `${database}.restore-${identity}`;
    const intent = NodePath.join(backup, ".database-restore.json");
    await NodeFSP.writeFile(intent, JSON.stringify({ source, target: database, temporary }));
    await NodeFSP.writeFile(temporary, "previous-database");
    const buffer = await NodeFSP.stat(temporary, { bigint: true });
    await NodeFSP.writeFile(
      `${intent}.complete`,
      JSON.stringify({ device: buffer.dev.toString(), inode: buffer.ino.toString() }),
    );
    await restoreQualifiedBackupFile(source, database);
    assert.equal((await NodeFSP.stat(database, { bigint: true })).ino, buffer.ino);
    await restoreQualifiedBackupFile(source, database);
    assert.equal((await NodeFSP.stat(database, { bigint: true })).ino, buffer.ino);
    const settingsSource = NodePath.join(backup, "settings.json");
    const settingsTarget = NodePath.join(base, "userdata", "settings.json");
    await NodeFSP.writeFile(settingsSource, "previous-settings");
    const settingsIdentity = NodeCrypto.createHash("sha256")
      .update(settingsSource)
      .digest("hex")
      .slice(0, 16);
    const settingsBuffer = `${settingsTarget}.restore-${settingsIdentity}`;
    await NodeFSP.writeFile(
      NodePath.join(backup, ".settings.json-restore.json"),
      JSON.stringify({ source: settingsSource, target: settingsTarget, temporary: settingsBuffer }),
    );
    await NodeFSP.writeFile(settingsBuffer, "partial-copy");
    await restoreQualifiedBackupFile(settingsSource, settingsTarget);
    assert.equal(await NodeFSP.readFile(settingsTarget, "utf8"), "previous-settings");
    await NodeAssert.rejects(NodeFSP.access(settingsBuffer));
    assert.equal(await NodeFSP.readFile(source, "utf8"), "previous-database");
  });
});

it("finishes a rollback whose every journal write was cut off once", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    await NodeFSP.mkdir(backup, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(backup, "database"), "previous-database");
    await NodeFSP.writeFile(database, "failed-trial-database");
    // Power loss or a full disk leaves the file created and nothing in it.
    const originalOpen = NodeFSP.open;
    const cutOff = new Set<string>();
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const file = String(args[0]);
      if (args[1] !== "wx" || !file.includes(".json") || cutOff.has(file)) return handle;
      cutOff.add(file);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "writeFile")
            return async () => {
              throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    const failures: unknown[] = [];
    try {
      // The service manager restarts the launcher, which resumes the same rollback.
      for (let start = 0; start < 6; start++) {
        try {
          await retainQualifiedAdvancedState(base, database, backup);
          await restoreQualifiedBackupFile(NodePath.join(backup, "database"), database);
          break;
        } catch (cause) {
          failures.push((cause as NodeJS.ErrnoException).code ?? cause);
        }
      }
    } finally {
      open.mockRestore();
    }
    assert.deepEqual(failures, ["ENOSPC", "ENOSPC", "ENOSPC", "ENOSPC"]);
    assert.equal(await NodeFSP.readFile(database, "utf8"), "previous-database");
    assert.equal(
      await NodeFSP.readFile(NodePath.join(backup, "advanced-state", "database"), "utf8"),
      "failed-trial-database",
    );
  });
});

it("preserves a restore buffer whose durable ownership is unknown", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    await NodeFSP.mkdir(backup, { recursive: true });
    const source = NodePath.join(backup, "database");
    await NodeFSP.writeFile(source, "previous-database");
    const identity = NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
    const temporary = `${database}.restore-${identity}`;
    await NodeFSP.writeFile(temporary, "unowned-copy");
    await NodeAssert.rejects(restoreQualifiedBackupFile(source, database), /unknown prior effects/);
    assert.equal(await NodeFSP.readFile(temporary, "utf8"), "unowned-copy");
    assert.equal(await NodeFSP.readFile(database, "utf8"), "before-database");
  });
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- This integration fixture requires the actual macOS syscall.
it.runIf(NodeOS.platform() === "darwin")(
  "uses native clones for both preflight and copying and preserves an existing destination",
  async () => {
    await fixture(async (base, database) => {
      assert.equal((await preflightQualifiedBackup(base, database)).method, "clone");
      const target = NodePath.join(base, "native-clone");
      assert.deepEqual(await copyQualifiedBackupFile(database, target), {
        method: "clone",
        bytes: 15,
      });
      assert.equal(await NodeFSP.readFile(target, "utf8"), "before-database");
      assert.notEqual((await NodeFSP.stat(target)).ino, (await NodeFSP.stat(database)).ino);
      await NodeFSP.writeFile(target, "existing-sentinel");
      const before = await NodeFSP.stat(target);
      await NodeAssert.rejects(copyQualifiedBackupFile(database, target), { code: "EEXIST" });
      assert.equal((await NodeFSP.stat(target)).ino, before.ino);
      assert.equal(await NodeFSP.readFile(target, "utf8"), "existing-sentinel");
      assert.equal(await NodeFSP.readFile(database, "utf8"), "before-database");
      assert.deepEqual(
        (await NodeFSP.readdir(base)).filter((name) => name.startsWith(".qualified-clone-")),
        [],
      );
    });
  },
);

async function withDarwinCloneProcess(
  run: (source: string, target: string) => Promise<{ stdout: string; cause?: Error }>,
  body: () => Promise<void>,
) {
  const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("darwin");
  const process = vi.spyOn(NodeChildProcess, "execFile").mockImplementation((...args) => {
    const [executable, argv, options, callback] = args;
    assert.equal(executable, "/usr/bin/osascript");
    assert.isArray(argv);
    const command = argv as readonly string[];
    assert.deepEqual(command.slice(0, 3), ["-l", "JavaScript", "-e"]);
    assert.include(command[3]!, 'ObjC.bindFunction("clonefile"');
    assert.notInclude(command[3]!, "Application(");
    assert.deepEqual(options, {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    });
    const complete = callback as (cause: Error | null, stdout: string, stderr: string) => void;
    void run(command[4]!, command[5]!).then(
      ({ stdout, cause }) => complete(cause ?? null, stdout, ""),
      (cause: Error) => complete(cause, "", ""),
    );
    return {} as NodeChildProcess.ChildProcess;
  });
  try {
    await body();
  } finally {
    process.mockRestore();
    platform.mockRestore();
  }
}

it("normalizes Darwin unsupported errno and checks capacity before any full copy", async () => {
  await fixture(async (base, database) => {
    const free = await NodeFSP.statfs(base, { bigint: true });
    const target = NodePath.join(base, "capacity-target");
    const capacity = vi.spyOn(NodeFSP, "statfs").mockResolvedValue({ ...free, bavail: 0n });
    try {
      for (const errno of [18, 22, 45, 78, 102]) {
        await withDarwinCloneProcess(
          async () => ({ stdout: `${errno}\n` }),
          async () => {
            await NodeAssert.rejects(
              copyQualifiedBackupFile(database, target),
              /recovery-capacity/,
            );
          },
        );
        await NodeAssert.rejects(NodeFSP.lstat(target), { code: "ENOENT" });
      }
    } finally {
      capacity.mockRestore();
    }
    await NodeFSP.writeFile(database, "small-copy");
    await withDarwinCloneProcess(
      async () => ({ stdout: "45\n" }),
      async () => {
        assert.deepEqual(await copyQualifiedBackupFile(database, target), {
          method: "copy",
          bytes: 10,
        });
      },
    );
    assert.equal(await NodeFSP.readFile(target, "utf8"), "small-copy");
    assert.deepEqual(
      (await NodeFSP.readdir(base)).filter((name) => name.startsWith(".qualified-clone-")),
      [],
    );
  });
});

it("cleans owned clone output on malformed or failed subprocess responses without publishing or falling back", async () => {
  await fixture(async (base, database) => {
    const target = NodePath.join(base, "unpublished");
    for (const response of [
      { stdout: "unexpected output" },
      {
        stdout: "0\n",
        cause: Object.assign(new Error("synthetic timeout"), { killed: true, signal: "SIGKILL" }),
      },
      {
        stdout: "",
        cause: Object.assign(new Error("synthetic missing bridge"), { code: "ENOENT" }),
      },
    ]) {
      await withDarwinCloneProcess(
        async (_source, temporary) => {
          await NodeFSP.writeFile(temporary, "owned-clone-output", { flag: "wx" });
          return response;
        },
        async () => {
          await NodeAssert.rejects(
            copyQualifiedBackupFile(database, target),
            /Native recovery clone/,
          );
        },
      );
      await NodeAssert.rejects(NodeFSP.lstat(target), { code: "ENOENT" });
      assert.deepEqual(
        (await NodeFSP.readdir(base)).filter((name) => name.startsWith(".qualified-clone-")),
        [],
      );
    }
  });
});

it("preserves a racing destination and fails closed on native permission and space errors", async () => {
  await fixture(async (base, database) => {
    const target = NodePath.join(base, "racing-target");
    await withDarwinCloneProcess(
      async (_source, temporary) => {
        await NodeFSP.writeFile(temporary, "clone-output", { flag: "wx" });
        await NodeFSP.writeFile(target, "race-sentinel", { flag: "wx" });
        return { stdout: "0\n" };
      },
      async () => {
        await NodeAssert.rejects(copyQualifiedBackupFile(database, target), { code: "EEXIST" });
      },
    );
    assert.equal(await NodeFSP.readFile(target, "utf8"), "race-sentinel");
    for (const [errno, code] of [
      [13, "EACCES"],
      [17, "EEXIST"],
      [28, "ENOSPC"],
      [999, "UNKNOWN"],
    ] as const) {
      await withDarwinCloneProcess(
        async () => ({ stdout: `${errno}\n` }),
        async () => {
          await NodeAssert.rejects(
            copyQualifiedBackupFile(database, NodePath.join(base, "no-copy")),
            { code },
          );
        },
      );
      await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(base, "no-copy")), { code: "ENOENT" });
    }
    assert.deepEqual(
      (await NodeFSP.readdir(base)).filter((name) => name.startsWith(".qualified-clone-")),
      [],
    );
  });
});

it("retains the Node forced-clone primitive on non-Darwin hosts", async () => {
  await fixture(async (base, database) => {
    const originalCopy = NodeFSP.copyFile;
    const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
    const native = vi.spyOn(NodeChildProcess, "execFile");
    const copy = vi.spyOn(NodeFSP, "copyFile").mockImplementation((source, target, flags) => {
      assert.equal(flags, NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE_FORCE);
      return originalCopy(source, target, NodeFS.constants.COPYFILE_EXCL);
    });
    try {
      assert.equal(
        (await copyQualifiedBackupFile(database, NodePath.join(base, "linux-target"))).method,
        "clone",
      );
      assert.equal(copy.mock.calls.length, 1);
      assert.equal(native.mock.calls.length, 0);
    } finally {
      copy.mockRestore();
      native.mockRestore();
      platform.mockRestore();
    }
  });
});

it("copies a Linux fallback in concurrent chunks and removes a partial copy after a failed write", async () => {
  await fixture(async (base, database) => {
    const chunk = 8 * 1024 * 1024;
    const contents = NodeCrypto.randomBytes(2 * chunk + chunk / 2 + 3);
    await NodeFSP.writeFile(database, contents);
    await NodeFSP.chmod(database, 0o640);
    const empty = NodePath.join(base, "userdata", "empty");
    await NodeFSP.writeFile(empty, "");
    const failed = NodePath.join(base, "failed");
    const space = Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
    let failedWrites = 0;
    const originalOpen = NodeFSP.open;
    const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
    const clone = vi
      .spyOn(NodeFSP, "copyFile")
      .mockImplementation(async (_source, _target, flags) => {
        assert.equal(
          flags,
          NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE_FORCE,
        );
        throw unsupported();
      });
    // The second chunk's write to the "failed" target reports a full disk.
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== failed) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "write")
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              if (position !== chunk) return target.write(buffer, offset, length, position);
              failedWrites += 1;
              throw space;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    try {
      const copied = NodePath.join(base, "copied");
      assert.deepEqual(await copyQualifiedBackupFile(database, copied), {
        method: "copy",
        bytes: contents.length,
      });
      assert.isTrue((await NodeFSP.readFile(copied)).equals(contents));
      assert.equal((await NodeFSP.stat(copied)).mode & 0o777, 0o640);
      assert.equal(clone.mock.calls.length, 1);
      await copyQualifiedBackupFile(empty, NodePath.join(base, "empty-copy"));
      assert.equal((await NodeFSP.stat(NodePath.join(base, "empty-copy"))).size, 0);

      await NodeAssert.rejects(
        copyQualifiedBackupFile(database, failed),
        (cause) => cause === space,
      );
      assert.equal(failedWrites, 1);
      await NodeAssert.rejects(NodeFSP.lstat(failed), { code: "ENOENT" });
    } finally {
      open.mockRestore();
      clone.mockRestore();
      platform.mockRestore();
    }
  });
});

function cpuSnapshot(busy: number, idle: number, count = 4): NodeOS.CpuInfo[] {
  return Array.from({ length: count }, () => ({
    model: "synthetic CPU",
    speed: 1000,
    times: { user: busy, nice: 0, sys: 0, irq: 0, idle },
  }));
}

async function checkLinuxCopyConcurrency(
  expected: number,
  parallelism: () => number,
  snapshots: () => NodeOS.CpuInfo[],
  chunks = 6,
) {
  await fixture(async (base, database) => {
    const chunk = 8 * 1024 * 1024;
    await NodeFSP.truncate(database, chunks * chunk);
    const destination = NodePath.join(base, "cpu-selected-copy");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let maximum = 0;
    const originalOpen = NodeFSP.open;
    const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
    const capacity = vi.spyOn(NodeOS, "availableParallelism").mockImplementation(parallelism);
    const cpus = vi.spyOn(NodeOS, "cpus").mockImplementation(snapshots);
    const clone = vi.spyOn(NodeFSP, "copyFile").mockRejectedValue(unsupported());
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== database) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read")
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              active += 1;
              maximum = Math.max(maximum, active);
              entered.resolve();
              try {
                await release.promise;
                return await target.read(buffer, offset, length, position);
              } finally {
                active -= 1;
              }
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copying = copyQualifiedBackupFile(database, destination);
    try {
      await entered.promise;
      assert.equal(active, 1, "baseline starts before CPU sampling completes");
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(active, expected, "CPU evidence selects concurrent positioned reads");
      release.resolve();
      assert.deepEqual(await copying, { method: "copy", bytes: chunks * chunk });
      assert.equal(maximum, expected);
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      release.resolve();
      await copying.catch(() => {});
      vi.useRealTimers();
      open.mockRestore();
      clone.mockRestore();
      cpus.mockRestore();
      capacity.mockRestore();
      platform.mockRestore();
    }
  });
}

it.each([
  { name: "idle host", available: 8, busy: 0, idle: 100, expected: 4 },
  { name: "two-core capacity hint", available: 2, busy: 0, idle: 100, expected: 2 },
  { name: "one-core capacity hint", available: 1, busy: 0, idle: 100, expected: 1 },
  { name: "one spare core", available: 4, busy: 75, idle: 25, expected: 2 },
  {
    name: "one spare core among ten CPUs",
    available: 10,
    busy: 900,
    idle: 100,
    count: 10,
    expected: 2,
  },
  { name: "less than one spare core", available: 4, busy: 90, idle: 10, expected: 1 },
  { name: "zero capacity hint", available: 0, busy: 0, idle: 100, expected: 4 },
  { name: "nonfinite capacity hint", available: NaN, busy: 0, idle: 100, expected: 4 },
  { name: "fractional capacity hint", available: 1.5, busy: 0, idle: 100, expected: 4 },
])(
  "selects Linux copy concurrency for $name",
  async ({ available, busy, idle, count = 4, expected }) => {
    let samples = 0;
    await checkLinuxCopyConcurrency(
      expected,
      () => available,
      () => {
        if (available === 1) {
          samples += 1;
          throw new Error("one-core copies must not sample");
        }
        return samples++ === 0 ? cpuSnapshot(0, 0, count) : cpuSnapshot(busy, idle, count);
      },
    );
    assert.equal(samples, available === 1 ? 0 : 2);
  },
);

it.each([
  { name: "empty", after: [] },
  { name: "mismatched", after: cpuSnapshot(100, 200, 3) },
  { name: "reset", after: cpuSnapshot(0, 200) },
  { name: "nonfinite", after: cpuSnapshot(Infinity, 200) },
  { name: "zero total delta", after: cpuSnapshot(100, 100) },
])("keeps aggressive Linux copy capacity with $name CPU evidence", async ({ after }) => {
  let samples = 0;
  await checkLinuxCopyConcurrency(
    4,
    () => 4,
    () => (samples++ === 0 ? cpuSnapshot(100, 100) : after),
  );
});

it.each([0, 1])(
  "keeps aggressive Linux copy capacity when CPU snapshot %i throws",
  async (failsAt) => {
    let samples = 0;
    await checkLinuxCopyConcurrency(
      4,
      () => 4,
      () => {
        if (samples++ === failsAt) throw new Error("synthetic CPU lookup failure");
        return cpuSnapshot(0, 0);
      },
    );
  },
);

it("keeps the four-loop ceiling when the capacity hint throws", async () => {
  let samples = 0;
  await checkLinuxCopyConcurrency(
    4,
    () => {
      throw new Error("synthetic capacity lookup failure");
    },
    () => cpuSnapshot(0, samples++ * 100),
  );
});

it("counts nice, system and interrupt CPU time as busy", async () => {
  let samples = 0;
  await checkLinuxCopyConcurrency(
    1,
    () => 4,
    () => {
      const value = samples++ * 100;
      return cpuSnapshot(0, 0).map((cpu) => ({
        ...cpu,
        times: { user: 0, nice: value, sys: value, irq: value, idle: 0 },
      }));
    },
  );
});

it.each([false, true])(
  "cancels Linux sampling when the baseline settles early (failure=%s)",
  async (fails) => {
    await fixture(async (base, database) => {
      await NodeFSP.truncate(database, 3 * 8 * 1024 * 1024);
      const destination = NodePath.join(base, "early-copy");
      const failure = Object.assign(new Error("synthetic early write failure"), { code: "ENOSPC" });
      const originalOpen = NodeFSP.open;
      const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
      const capacity = vi.spyOn(NodeOS, "availableParallelism").mockReturnValue(4);
      const cpus = vi.spyOn(NodeOS, "cpus").mockReturnValue(cpuSnapshot(0, 0));
      const clone = vi.spyOn(NodeFSP, "copyFile").mockRejectedValue(unsupported());
      const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (!fails || args[0] !== destination) return handle;
        return new Proxy(handle, {
          get(target, property) {
            if (property === "write")
              return async () => {
                throw failure;
              };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const copying = copyQualifiedBackupFile(database, destination);
        if (fails) {
          await NodeAssert.rejects(copying, (cause) => cause === failure);
          await NodeAssert.rejects(NodeFSP.lstat(destination), { code: "ENOENT" });
        } else {
          assert.equal((await copying).bytes, 3 * 8 * 1024 * 1024);
        }
        assert.equal(cpus.mock.calls.length, 1);
        assert.equal(vi.getTimerCount(), 0);
        await vi.advanceTimersByTimeAsync(100);
        assert.equal(cpus.mock.calls.length, 1);
      } finally {
        vi.useRealTimers();
        open.mockRestore();
        clone.mockRestore();
        cpus.mockRestore();
        capacity.mockRestore();
        platform.mockRestore();
      }
    });
  },
);

it("bypasses CPU sampling for empty, single-chunk and cloned Linux files", async () => {
  await fixture(async (base, database) => {
    const originalCopy = NodeFSP.copyFile;
    const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
    const cpus = vi.spyOn(NodeOS, "cpus");
    const clone = vi.spyOn(NodeFSP, "copyFile").mockRejectedValue(unsupported());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const size of [0, 1, 8 * 1024 * 1024]) {
        await NodeFSP.truncate(database, size);
        assert.deepEqual(
          await copyQualifiedBackupFile(database, NodePath.join(base, `small-${size}`)),
          {
            method: "copy",
            bytes: size,
          },
        );
      }
      await NodeFSP.truncate(database, 2 * 8 * 1024 * 1024);
      clone.mockImplementation((source, target) =>
        originalCopy(source, target, NodeFS.constants.COPYFILE_EXCL),
      );
      assert.equal(
        (await copyQualifiedBackupFile(database, NodePath.join(base, "cloned-large"))).method,
        "clone",
      );
      assert.equal(cpus.mock.calls.length, 0);
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
      clone.mockRestore();
      cpus.mockRestore();
      platform.mockRestore();
    }
  });
});

it("caps idle Linux copy workers at the file's chunk count", async () => {
  let samples = 0;
  await checkLinuxCopyConcurrency(
    2,
    () => 4,
    () => cpuSnapshot(0, samples++ * 100),
    2,
  );
});

it("settles every started Linux copy loop before closing and removing a failed output", async () => {
  await fixture(async (base, database) => {
    const chunk = 8 * 1024 * 1024;
    await NodeFSP.truncate(database, 6 * chunk);
    const destination = NodePath.join(base, "settled-failure");
    const baselineEntered = Promise.withResolvers<void>();
    const baselineRelease = Promise.withResolvers<void>();
    const failedWrite = Promise.withResolvers<void>();
    const failure = Object.assign(new Error("synthetic concurrent disk full"), { code: "ENOSPC" });
    const originalOpen = NodeFSP.open;
    let samples = 0;
    let reads = 0;
    let closes = 0;
    let active = 0;
    const platform = vi.spyOn(NodeOS, "platform").mockReturnValue("linux");
    const capacity = vi.spyOn(NodeOS, "availableParallelism").mockReturnValue(4);
    const cpus = vi.spyOn(NodeOS, "cpus").mockImplementation(() => cpuSnapshot(0, samples++ * 100));
    const clone = vi.spyOn(NodeFSP, "copyFile").mockRejectedValue(unsupported());
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read")
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              reads += 1;
              active += 1;
              try {
                if (position === 0) {
                  baselineEntered.resolve();
                  await baselineRelease.promise;
                }
                return await target.read(buffer, offset, length, position);
              } finally {
                active -= 1;
              }
            };
          if (property === "write")
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              if (position !== 0) {
                failedWrite.resolve();
                throw failure;
              }
              return target.write(buffer, offset, length, position);
            };
          if (property === "close")
            return async () => {
              assert.equal(active, 0, "handles remain open until every read settles");
              closes += 1;
              await target.close();
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copying = copyQualifiedBackupFile(database, destination);
    const rejected = NodeAssert.rejects(copying, (cause) => cause === failure);
    try {
      await baselineEntered.promise;
      await vi.advanceTimersByTimeAsync(100);
      await failedWrite.promise;
      assert.equal(reads, 4);
      assert.equal(closes, 0);
      await NodeFSP.access(destination);
      baselineRelease.resolve();
      await rejected;
      assert.equal(closes, 2);
      assert.equal(reads, 4, "a failed loop prevents claiming additional chunks");
      await NodeAssert.rejects(NodeFSP.lstat(destination), { code: "ENOENT" });
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      baselineRelease.resolve();
      await copying.catch(() => {});
      await rejected.catch(() => {});
      vi.useRealTimers();
      open.mockRestore();
      clone.mockRestore();
      cpus.mockRestore();
      capacity.mockRestore();
      platform.mockRestore();
    }
  });
});

it("reserves the exact copy rollback buffer and trial headroom before stopping", async () => {
  await fixture(async (base, database) => {
    await NodeFSP.writeFile(`${database}-wal`, "wal");
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "settings.json"), "{}");
    const bytes = 20;
    const required = 2 * bytes + Math.ceil(0.05 * bytes) + 1024 * 1024;
    const adapter: QualifiedBackupAdapter = {
      copyFile: async () => {
        throw unsupported();
      },
      availableBytes: async () => required - 1,
    };
    await NodeAssert.rejects(
      preflightQualifiedBackup(base, database, adapter),
      /recovery-capacity:/,
    );
    assert.deepEqual(
      await preflightQualifiedBackup(base, database, {
        ...adapter,
        availableBytes: async () => required,
      }),
      { method: "copy", bytes },
    );
    assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
  });
});

it("reads protocol-one receipts with or without optional copy and sync durations", async () => {
  await fixture(async (base) => {
    const legacy = {
      protocol: 1 as const,
      updateId: "legacy",
      method: "copy" as const,
      bytes: 15,
      startedAt: "2026-10-10T12:00:00.000Z",
      completedAt: "2026-10-10T12:00:00.015Z",
      durationMs: 15,
    };
    for (const receipt of [legacy, { ...legacy, updateId: "timed", copyMs: 8, syncMs: 4 }]) {
      const directory = NodePath.join(base, "runtime", "db-backup", receipt.updateId);
      await NodeFSP.mkdir(directory, { recursive: true });
      await writeQualifiedBackupReceipt(directory, receipt);
      assert.deepEqual(await readQualifiedBackupReceipt(base, receipt.updateId), receipt);
    }
    const receiptPath = NodePath.join(base, "runtime", "db-backup", "timed", "backup-receipt.json");
    for (const durations of [{ copyMs: -1 }, { syncMs: "bad" }, { copyMs: null }]) {
      await NodeFSP.writeFile(
        receiptPath,
        JSON.stringify({ ...legacy, updateId: "timed", ...durations }),
      );
      await NodeAssert.rejects(readQualifiedBackupReceipt(base, "timed"), /receipt is invalid/);
    }
  });
});

const cleanupId = "12345678-1234-4234-8234-123456789abc";
const recoveryNames = [
  "database",
  "database-wal",
  "database-shm",
  ...QUALIFIED_STARTUP_STATE_FILES,
];

async function cleanupFixture(
  body: (input: {
    base: string;
    database: string;
    generation: string;
    advanced: string;
    binding: { transactionId: string; qualified: { fixture: string } };
    remove: (terminal?: "committed" | "rolled-back" | "failed-before-trial") => Promise<void>;
  }) => Promise<void>,
) {
  await fixture(async (allocated) => {
    const base = await NodeFSP.realpath(allocated);
    const database = NodePath.join(base, "userdata", "statev2.sqlite");
    const generation = NodePath.join(base, "runtime", "db-backup", cleanupId);
    const advanced = NodePath.join(generation, "advanced-state");
    await NodeFSP.mkdir(advanced, { recursive: true, mode: 0o700 });
    const binding = { transactionId: cleanupId, qualified: { fixture: "terminal-binding" } };
    await NodeFSP.writeFile(
      NodePath.join(generation, "paired-binding.json"),
      JSON.stringify(binding),
    );
    for (const directory of [generation, advanced]) {
      for (const name of recoveryNames)
        await NodeFSP.writeFile(NodePath.join(directory, name), "recovery");
      for (const name of ["paired-settings.json", "rename-journal.json", "unknown-extra"])
        await NodeFSP.writeFile(NodePath.join(directory, name), "keep");
    }
    await NodeFSP.writeFile(NodePath.join(generation, "resume-dispatched.json"), "keep");
    for (const suffix of ["-wal", "-shm"])
      await NodeFSP.writeFile(`${database}${suffix}`, "live-sidecar");
    for (const name of QUALIFIED_STARTUP_STATE_FILES)
      await NodeFSP.writeFile(NodePath.join(base, "userdata", name), "live-settings");
    const live = await Promise.all(
      [
        database,
        `${database}-wal`,
        `${database}-shm`,
        ...QUALIFIED_STARTUP_STATE_FILES.map((name) => NodePath.join(base, "userdata", name)),
      ].map(async (path) => ({
        path,
        stat: await NodeFSP.stat(path, { bigint: true }),
        bytes: await NodeFSP.readFile(path),
      })),
    );
    try {
      await body({
        base,
        database,
        generation,
        advanced,
        binding,
        remove: (terminal = "committed") =>
          removeQualifiedRecoveryPayload(base, cleanupId, database, binding, terminal),
      });
    } finally {
      vi.restoreAllMocks();
      for (const file of live) {
        const stat = await NodeFSP.stat(file.path, { bigint: true });
        assert.equal(stat.dev, file.stat.dev);
        assert.equal(stat.ino, file.stat.ino);
        assert.deepEqual(await NodeFSP.readFile(file.path), file.bytes);
      }
    }
  });
}

async function completedRestore(generation: string, database: string, name = "database") {
  const source = NodePath.join(generation, name);
  const target = name === "database" ? database : NodePath.join(NodePath.dirname(database), name);
  const temporary = `${target}.restore-${NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 16)}`;
  const intent = NodePath.join(generation, `.${name}-restore.json`);
  await NodeFSP.writeFile(intent, JSON.stringify({ source, target, temporary }));
  // Completed restore identities are historical; live WAL and settings may have been replaced.
  await NodeFSP.writeFile(`${intent}.complete`, JSON.stringify({ device: "0", inode: "0" }));
  return { source, target, temporary, intent };
}

it("removes only exact qualified payload names and is idempotent, preserving unknown entries and directories", async () => {
  await cleanupFixture(async ({ generation, advanced, remove }) => {
    await remove();
    await remove();
    for (const directory of [generation, advanced]) {
      assert.isTrue((await NodeFSP.lstat(directory)).isDirectory());
      for (const name of recoveryNames)
        await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(directory, name)), { code: "ENOENT" });
      for (const name of ["paired-settings.json", "rename-journal.json", "unknown-extra"])
        assert.equal(await NodeFSP.readFile(NodePath.join(directory, name), "utf8"), "keep");
    }
    assert.equal(
      await NodeFSP.readFile(NodePath.join(generation, "resume-dispatched.json"), "utf8"),
      "keep",
    );
  });
});

it.each([
  "runtime",
  "db-backup",
  "generation",
  "advanced-state",
  "payload-symlink",
  "payload-hardlink",
  "payload-directory",
  "writable-directory",
  "wrong-owner",
  "binding",
  "live-identity",
  "settings-hardlink",
])("holds unsafe recovery cleanup: %s", async (attack) => {
  await cleanupFixture(async ({ base, database, generation, advanced, remove }) => {
    const payload = NodePath.join(generation, "database");
    if (["runtime", "db-backup", "generation", "advanced-state"].includes(attack)) {
      const path =
        attack === "runtime"
          ? NodePath.join(base, "runtime")
          : attack === "db-backup"
            ? NodePath.dirname(generation)
            : attack === "generation"
              ? generation
              : advanced;
      await NodeFSP.rename(path, `${path}-original`);
      await NodeFSP.symlink(`${path}-original`, path);
    } else if (attack === "writable-directory") await NodeFSP.chmod(generation, 0o777);
    else if (attack === "binding")
      await NodeFSP.writeFile(NodePath.join(generation, "paired-binding.json"), "{}");
    else if (attack === "wrong-owner") {
      const original = NodeFSP.lstat;
      vi.spyOn(NodeFSP, "lstat").mockImplementation(
        async (...args: Parameters<typeof NodeFSP.lstat>) => {
          const stat = await original(...args);
          return String(args[0]).endsWith(cleanupId)
            ? Object.assign(stat, { uid: BigInt(stat.uid) + 1n })
            : stat;
        },
      );
    } else if (attack === "live-identity") {
      const original = NodeFSP.lstat;
      const live = await NodeFSP.lstat(database, { bigint: true });
      vi.spyOn(NodeFSP, "lstat").mockImplementation(
        async (...args: Parameters<typeof NodeFSP.lstat>) => {
          const stat = await original(...args);
          return String(args[0]).endsWith("/database")
            ? Object.assign(stat, { dev: live.dev, ino: live.ino })
            : stat;
        },
      );
    } else {
      const selected =
        attack === "settings-hardlink" ? NodePath.join(generation, "settings.json") : payload;
      await NodeFSP.unlink(selected);
      if (attack === "payload-directory") await NodeFSP.mkdir(selected);
      else if (attack === "payload-symlink") await NodeFSP.symlink(database, selected);
      else
        await NodeFSP.link(
          attack === "settings-hardlink"
            ? NodePath.join(base, "userdata", "settings.json")
            : database,
          selected,
        );
    }
    await NodeAssert.rejects(remove());
    assert.isTrue((await NodeFSP.stat(advanced)).isDirectory());
    assert.isTrue((await NodeFSP.stat(generation)).isDirectory());
  });
});

it.each(["..", cleanupId.toUpperCase(), "not-a-uuid"])(
  "rejects cleanup update ID %s",
  async (id) => {
    await cleanupFixture(async ({ base, database, binding, generation }) => {
      await NodeAssert.rejects(
        removeQualifiedRecoveryPayload(
          base,
          id,
          database,
          { ...binding, transactionId: id },
          "committed",
        ),
        /invalid-update-id/,
      );
      assert.equal(
        await NodeFSP.readFile(NodePath.join(generation, "database"), "utf8"),
        "recovery",
      );
    });
  },
);

it("holds a directory swap after pinning without deleting live files", async () => {
  await cleanupFixture(async ({ generation, base, remove }) => {
    const original = NodeFSP.open;
    let swapped = false;
    vi.spyOn(NodeFSP, "open").mockImplementation(
      async (...args: Parameters<typeof NodeFSP.open>) => {
        const handle = await original(...args);
        if (!swapped && String(args[0]).endsWith(cleanupId)) {
          swapped = true;
          await NodeFSP.rename(generation, `${generation}-original`);
          await NodeFSP.symlink(NodePath.join(base, "userdata"), generation);
        }
        return handle;
      },
    );
    await NodeAssert.rejects(remove(), /directory-changed/);
    assert.equal(
      await NodeFSP.readFile(NodePath.join(`${generation}-original`, "database"), "utf8"),
      "recovery",
    );
  });
});

it("retries a partially unlinked payload without touching receipts", async () => {
  await cleanupFixture(async ({ generation, remove }) => {
    const original = NodeFSP.unlink;
    let count = 0;
    const unlink = vi.spyOn(NodeFSP, "unlink").mockImplementation(async (path) => {
      if (++count === 2) throw Object.assign(new Error("fixture interruption"), { code: "EIO" });
      await original(path);
    });
    await NodeAssert.rejects(remove());
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, "database")), {
      code: "ENOENT",
    });
    unlink.mockRestore();
    await remove();
    assert.isTrue((await NodeFSP.lstat(NodePath.join(generation, "paired-binding.json"))).isFile());
  });
});

it("releases completed rollback journals despite rotated live WAL and settings identities", async () => {
  await cleanupFixture(async ({ generation, database, advanced, remove }) => {
    for (const name of ["database", "database-wal", "settings.json"])
      await completedRestore(generation, database, name);
    await NodeFSP.writeFile(NodePath.join(generation, ".restore-pending"), "");
    await remove("rolled-back");
    await remove("rolled-back");
    for (const name of ["database", "database-wal", "settings.json"])
      for (const suffix of ["", ".complete"])
        assert.isTrue(
          (
            await NodeFSP.lstat(NodePath.join(generation, `.${name}-restore.json${suffix}`))
          ).isFile(),
        );
    assert.isTrue((await NodeFSP.lstat(advanced)).isDirectory());
    assert.isTrue((await NodeFSP.lstat(NodePath.join(generation, ".restore-pending"))).isFile());
  });
});

it("keeps advanced state that rollback recorded as unproven through repeated cleanup", async () => {
  await cleanupFixture(async ({ generation, database, advanced, remove }) => {
    await retainQualifiedAdvancedStateThroughCleanup(generation, cleanupId);
    // Restart recovery repeats the decision; the durable record is not rewritten or rejected.
    await retainQualifiedAdvancedStateThroughCleanup(generation, cleanupId);
    for (const name of ["database", "database-wal", "settings.json"])
      await completedRestore(generation, database, name);
    await NodeFSP.writeFile(NodePath.join(generation, ".restore-pending"), "");
    await remove("rolled-back");
    await remove("rolled-back");
    for (const name of recoveryNames) {
      // The snapshot copy is released as usual; only the state rollback replaced is kept.
      await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, name)), { code: "ENOENT" });
      assert.equal(await NodeFSP.readFile(NodePath.join(advanced, name), "utf8"), "recovery");
    }
    assert.isTrue(
      (await NodeFSP.lstat(NodePath.join(generation, "advanced-state-retained.json"))).isFile(),
    );
  });
});

it.each(["empty-object", "other-update", "symlink"] as const)(
  "holds cleanup and recording when the advanced-state retention record is %s",
  async (fault) => {
    await cleanupFixture(async ({ base, generation, advanced, remove }) => {
      const record = NodePath.join(generation, "advanced-state-retained.json");
      if (fault === "symlink") {
        await NodeFSP.writeFile(NodePath.join(base, "elsewhere"), "{}");
        await NodeFSP.symlink(NodePath.join(base, "elsewhere"), record);
      } else
        await NodeFSP.writeFile(
          record,
          JSON.stringify(
            fault === "empty-object"
              ? {}
              : { schema: 1, updateId: "other", reason: "unproven-writer" },
          ),
        );
      await NodeAssert.rejects(
        remove("committed"),
        /recovery-cleanup: (retention-invalid|unsafe-journal)/,
      );
      await NodeAssert.rejects(retainQualifiedAdvancedStateThroughCleanup(generation, cleanupId));
      for (const directory of [generation, advanced])
        assert.equal(
          await NodeFSP.readFile(NodePath.join(directory, "database"), "utf8"),
          "recovery",
        );
    });
  },
);

it("discards an interrupted snapshot copy without following links or touching live state", async () => {
  await cleanupFixture(async ({ base, generation, database }) => {
    const staging = `${generation}.staging`;
    const outside = NodePath.join(base, "outside");
    await NodeFSP.mkdir(outside);
    await NodeFSP.writeFile(NodePath.join(outside, "keep"), "keep");
    await NodeFSP.mkdir(NodePath.join(staging, ".qualified-clone-abc"), {
      recursive: true,
      mode: 0o700,
    });
    await NodeFSP.writeFile(NodePath.join(staging, "database"), "partial");
    await NodeFSP.writeFile(NodePath.join(staging, "paired-binding.json"), "{}");
    await NodeFSP.writeFile(NodePath.join(staging, ".qualified-clone-abc", "file"), "partial");
    await NodeFSP.symlink(outside, NodePath.join(staging, "link-out"));
    await NodeFSP.symlink(database, NodePath.join(staging, "link-live"));
    assert.equal(await discardQualifiedSnapshotStaging(base, cleanupId), "discarded");
    await NodeAssert.rejects(NodeFSP.lstat(staging), { code: "ENOENT" });
    assert.equal(await NodeFSP.readFile(NodePath.join(outside, "keep"), "utf8"), "keep");
    // The completed generation is a different path and is not this function's to remove.
    assert.isTrue((await NodeFSP.lstat(generation)).isDirectory());
    assert.equal(await discardQualifiedSnapshotStaging(base, cleanupId), "absent");
  });
});

it("removes a staging path that is itself a link without touching its target", async () => {
  await cleanupFixture(async ({ base, generation }) => {
    const target = NodePath.join(base, "userdata");
    await NodeFSP.symlink(target, `${generation}.staging`);
    assert.equal(await discardQualifiedSnapshotStaging(base, cleanupId), "discarded");
    await NodeAssert.rejects(NodeFSP.lstat(`${generation}.staging`), { code: "ENOENT" });
    assert.isTrue((await NodeFSP.lstat(NodePath.join(target, "statev2.sqlite"))).isFile());
  });
});

it("reports no staging when the recovery directories do not exist yet", async () => {
  await fixture(async (allocated) => {
    const base = await NodeFSP.realpath(allocated);
    assert.equal(await discardQualifiedSnapshotStaging(base, cleanupId), "absent");
    await NodeFSP.mkdir(NodePath.join(base, "runtime", "db-backup"), { mode: 0o700 });
    assert.equal(await discardQualifiedSnapshotStaging(base, cleanupId), "absent");
  });
});

it.each(["invalid-id", "aliased-base", "linked-db-backup", "writable-db-backup"] as const)(
  "refuses to discard snapshot staging through %s",
  async (attack) => {
    await cleanupFixture(async ({ base, generation }) => {
      const staging = `${generation}.staging`;
      await NodeFSP.mkdir(staging, { mode: 0o700 });
      await NodeFSP.writeFile(NodePath.join(staging, "partial"), "keep");
      const root = NodePath.dirname(generation);
      let id = cleanupId;
      let home = base;
      if (attack === "invalid-id") id = "../outside";
      else if (attack === "aliased-base") {
        home = NodePath.join(base, "alias");
        await NodeFSP.symlink(base, home);
      } else if (attack === "linked-db-backup") {
        await NodeFSP.rename(root, `${root}-original`);
        await NodeFSP.symlink(`${root}-original`, root);
      } else await NodeFSP.chmod(root, 0o777);
      await NodeAssert.rejects(
        discardQualifiedSnapshotStaging(home, id),
        /recovery-cleanup: (invalid-update-id|invalid-native-home|unsafe-directory)/,
      );
      const kept = attack === "linked-db-backup" ? `${root}-original` : root;
      assert.equal(
        await NodeFSP.readFile(NodePath.join(kept, `${cleanupId}.staging`, "partial"), "utf8"),
        "keep",
      );
    });
  },
);

it.each([
  "missing-intent",
  "missing-completion",
  "missing-main-pair",
  "temporary-present",
  "wrong-source",
  "wrong-temporary",
  "invalid-completion",
  "payload-completion",
  "journal-symlink",
  "journal-hardlink",
])("holds incomplete rollback cleanup: %s", async (attack) => {
  await cleanupFixture(async ({ generation, database, remove }) => {
    const journal = await completedRestore(generation, database);
    if (attack === "missing-intent" || attack === "missing-main-pair")
      await NodeFSP.unlink(journal.intent);
    if (attack === "missing-completion" || attack === "missing-main-pair")
      await NodeFSP.unlink(`${journal.intent}.complete`);
    if (attack === "temporary-present") await NodeFSP.writeFile(journal.temporary, "unfinished");
    if (attack === "wrong-source" || attack === "wrong-temporary")
      await NodeFSP.writeFile(
        journal.intent,
        JSON.stringify({
          source: attack === "wrong-source" ? database : journal.source,
          target: journal.target,
          temporary: attack === "wrong-temporary" ? database : journal.temporary,
        }),
      );
    if (attack === "invalid-completion")
      await NodeFSP.writeFile(
        `${journal.intent}.complete`,
        JSON.stringify({ device: 0, inode: "x" }),
      );
    if (attack === "payload-completion") {
      const stat = await NodeFSP.stat(journal.source, { bigint: true });
      await NodeFSP.writeFile(
        `${journal.intent}.complete`,
        JSON.stringify({ device: stat.dev.toString(), inode: stat.ino.toString() }),
      );
    }
    if (attack === "journal-symlink" || attack === "journal-hardlink") {
      await NodeFSP.unlink(journal.intent);
      if (attack === "journal-symlink") await NodeFSP.symlink(database, journal.intent);
      else await NodeFSP.link(database, journal.intent);
    }
    await NodeAssert.rejects(remove("rolled-back"));
    assert.equal(await NodeFSP.readFile(journal.source, "utf8"), "recovery");
  });
});

it.each(["committed", "failed-before-trial"] as const)(
  "holds unexpected restore evidence for %s",
  async (terminal) => {
    for (const name of [
      ".restore-pending",
      ".settings.json-restore.json",
      ".database-restore.json.complete",
    ]) {
      await cleanupFixture(async ({ generation, remove }) => {
        await NodeFSP.writeFile(NodePath.join(generation, name), "{}");
        await NodeAssert.rejects(remove(terminal), /restore-intent-unexpected/);
        assert.equal(
          await NodeFSP.readFile(NodePath.join(generation, "database"), "utf8"),
          "recovery",
        );
      });
    }
  },
);

it("holds a directory replacement immediately before payload unlink", async () => {
  await cleanupFixture(async ({ generation, base, remove }) => {
    const original = NodeFSP.lstat;
    let observations = 0;
    vi.spyOn(NodeFSP, "lstat").mockImplementation(
      async (...args: Parameters<typeof NodeFSP.lstat>) => {
        const stat = await original(...args);
        if (String(args[0]).endsWith("/database") && ++observations === 3) {
          // Generation and advanced payload scans precede the unlink-time identity check.
          await NodeFSP.rename(generation, `${generation}-original`);
          await NodeFSP.symlink(NodePath.join(base, "userdata"), generation);
        }
        return stat;
      },
    );
    await NodeAssert.rejects(remove(), /directory-changed/);
    assert.equal(observations, 3);
    assert.equal(
      await NodeFSP.readFile(NodePath.join(`${generation}-original`, "database"), "utf8"),
      "recovery",
    );
  });
});

it("rejects an aliased base and treats an absent generation as already removed", async () => {
  await cleanupFixture(async ({ base, database, binding, remove, generation }) => {
    const alias = NodePath.join(base, "alias");
    await NodeFSP.symlink(base, alias);
    await NodeAssert.rejects(
      removeQualifiedRecoveryPayload(alias, cleanupId, database, binding, "committed"),
      /invalid-native-home/,
    );
    await NodeFSP.rename(generation, `${generation}-preserved`);
    await remove();
    assert.equal(
      await NodeFSP.readFile(NodePath.join(`${generation}-preserved`, "database"), "utf8"),
      "recovery",
    );
  });
});

it("refuses unavailable pinned-directory access instead of treating it as a missing generation", async () => {
  await cleanupFixture(async ({ generation, remove }) => {
    vi.spyOn(NodeFSP, "stat").mockRejectedValue(
      Object.assign(new Error("fixture descriptor unavailable"), { code: "ENOENT" }),
    );
    await NodeAssert.rejects(remove(), /directory-access-unavailable/);
    assert.equal(await NodeFSP.readFile(NodePath.join(generation, "database"), "utf8"), "recovery");
  });
});

it("strict recovery rejects unsupported and cross-volume clones without a copy fallback and cleans its probe", async () => {
  await fixture(async (base, database) => {
    for (const code of ["ENOTSUP", "EXDEV", "ENOSYS", "EIO"]) {
      const flags: number[] = [];
      const adapter: QualifiedBackupAdapter = {
        availableBytes: async () => 1024 * 1024 * 1024,
        copyFile: async (_source, _target, flag) => {
          flags.push(flag);
          throw Object.assign(new Error("synthetic strict failure"), { code });
        },
      };
      await NodeAssert.rejects(
        preflightQualifiedBackup(base, database, adapter, { cloneRequired: true }),
        /recovery-clone-unavailable/,
      );
      await NodeAssert.rejects(
        copyQualifiedBackupFile(database, NodePath.join(base, `strict-${code}`), adapter, {
          cloneRequired: true,
        }),
        /recovery-clone-unavailable/,
      );
      assert.equal(flags.length, 2);
      assert.isTrue(flags.every((flag) => !!(flag & NodeFS.constants.COPYFILE_FICLONE_FORCE)));
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
      await NodeAssert.rejects(NodeFSP.access(NodePath.join(base, `strict-${code}`)));
    }
  });
});

it("recovery inspection counts only the database pair and required settings, without cloning the live files", async () => {
  await fixture(async (base, database) => {
    await NodeFSP.writeFile(`${database}-wal`, "wal");
    await NodeFSP.writeFile(`${database}-shm`, "shm");
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "settings.json"), "{}");
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "browser-cache"), "excluded cache");
    const { inspectQualifiedBackup } = await import("./qualifiedBackup.ts");
    const m = await inspectQualifiedBackup(base, database, {
      availableBytes: async () => 2 * 1024 * 1024,
      copyFile: async (source, target, flags) => {
        assert.equal(NodePath.basename(source), "source");
        assert.isTrue(
          NodePath.dirname(source).startsWith(NodePath.join(base, "runtime", ".clone-probe-")),
        );
        assert.isTrue(!!(flags & NodeFS.constants.COPYFILE_FICLONE_FORCE));
        await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
      },
    });
    assert.equal(m.bytes, 23);
    assert.equal(m.clone.status, "proved");
    assert.isTrue(m.cloneRequiredBytes < m.copyRequiredBytes);
    assert.isFalse(m.firstInstall);
    assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime")), []);
    await NodeFSP.rm(database);
    await NodeFSP.rm(`${database}-wal`);
    await NodeFSP.rm(`${database}-shm`);
    await NodeFSP.rm(NodePath.join(base, "userdata", "settings.json"));
    const first = await inspectQualifiedBackup(base, database, {
      availableBytes: async () => 2 * 1024 * 1024,
      copyFile: async () => {
        throw new Error("No probe or backup for a first install.");
      },
    });
    assert.isTrue(first.firstInstall);
    assert.equal(first.bytes, 0);
    assert.equal(first.clone.status, "unknown");
  });
});

it("removes only its partial .restore-<hash> file on ENOSPC without touching backup or live database", async () => {
  await fixture(async (base, database) => {
    const backup = NodePath.join(base, "runtime", "db-backup", "test-update");
    await NodeFSP.mkdir(backup, { recursive: true, mode: 0o700 });
    const source = NodePath.join(backup, "database");
    await NodeFSP.writeFile(source, "previous-database");
    await NodeFSP.writeFile(database, "trial-database");
    const sibling = `${database}.keep`;
    await NodeFSP.writeFile(sibling, "unrelated");
    const identity = NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
    const temporary = `${database}.restore-${identity}`;

    const fullDiskAdapter: QualifiedBackupAdapter = {
      availableBytes: async () => 1024 * 1024 * 1024,
      copyFile: async (_from, to, flags) => {
        if (flags & NodeFS.constants.COPYFILE_FICLONE_FORCE) {
          throw Object.assign(new Error("clone unsupported"), { code: "ENOTSUP" });
        }
        // Simulate a non-Linux copyFile that writes partial bytes before hitting ENOSPC.
        await NodeFSP.writeFile(to, "partial-", { flag: "wx" });
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };

    await NodeAssert.rejects(restoreQualifiedBackupFile(source, database, fullDiskAdapter), {
      code: "ENOSPC",
    });
    await NodeAssert.rejects(NodeFSP.access(temporary));
    assert.equal(await NodeFSP.readFile(source, "utf8"), "previous-database");
    assert.equal(await NodeFSP.readFile(database, "utf8"), "trial-database");
    assert.equal(await NodeFSP.readFile(sibling, "utf8"), "unrelated");

    // Once space returns, retrying the same restore succeeds cleanly.
    await restoreQualifiedBackupFile(source, database);
    await NodeAssert.rejects(NodeFSP.access(temporary));
    assert.equal(await NodeFSP.readFile(database, "utf8"), "previous-database");
    assert.equal(await NodeFSP.readFile(source, "utf8"), "previous-database");
    assert.equal(await NodeFSP.readFile(sibling, "utf8"), "unrelated");
  });
});
