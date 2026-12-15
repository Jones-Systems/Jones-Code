// oxlint-disable effecttsgo/node-builtin-import -- Synthetic launcher fixtures use native files and append descriptors.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const mib = 1024 * 1024;
const launcherEntry = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));

async function withLogFixture(
  check: (root: string, logPath: string, manager: NodeFSP.FileHandle) => Promise<void>,
) {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-boot-log-")),
  );
  try {
    const logPath = NodePath.join(root, "userdata", "logs", "boot-service.log");
    await NodeFSP.mkdir(NodePath.dirname(logPath), { recursive: true });
    const manager = await NodeFSP.open(logPath, "a", 0o600);
    try {
      await check(root, logPath, manager);
    } finally {
      await manager.close();
    }
  } finally {
    await NodeFSP.rm(root, { recursive: true });
  }
}

async function startLauncher(
  root: string,
  unit: string | undefined,
  fd: number,
  args: ReadonlyArray<string> = [launcherEntry, "__service-launcher"],
) {
  return new Promise<number | null>((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: root,
      // An empty fixture PATH prevents lookups against the host's live systemd manager.
      env: { HOME: root, PATH: root, T3CODE_HOME: root, T3_BOOT_SERVICE_UNIT: unit },
      stdio: ["ignore", fd, fd],
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    child.once("error", reject);
    child.once("close", resolve);
  });
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- These tests exercise native append descriptors on Unix.
describe.skipIf(NodeOS.platform() === "win32")("boot service output", () => {
  it("keeps the active inode and the latest three segments when writes cross the limit", async () => {
    const { BootServiceLog } = await import("./serviceLog.ts");
    await withLogFixture(async (_root, logPath, manager) => {
      const original = await manager.stat();
      const log = await BootServiceLog.open(logPath, [manager.fd], {
        fileBytes: 4,
        pendingBytes: 1024,
      });
      NodeAssert.ok(log);
      log.write("0000111122223333444455");
      await log.close();

      expect((await NodeFSP.stat(logPath)).ino).toBe(original.ino);
      // The manager held this descriptor open across all the rotations.
      await manager.writeFile("66");
      expect(await NodeFSP.readFile(logPath, "utf8")).toBe("5566");
      expect(await NodeFSP.readFile(`${logPath}.1`, "utf8")).toBe("4444");
      expect(await NodeFSP.readFile(`${logPath}.2`, "utf8")).toBe("3333");
      expect(await NodeFSP.readFile(`${logPath}.3`, "utf8")).toBe("2222");
      await expect(NodeFSP.stat(`${logPath}.4`)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("bounds the combined queue and drains short output from both streams on close", async () => {
    const { BootServiceLog } = await import("./serviceLog.ts");
    await withLogFixture(async (_root, logPath, manager) => {
      const log = await BootServiceLog.open(logPath, [manager.fd], {
        fileBytes: 1024,
        pendingBytes: 128,
      });
      const stdout = new NodeStream.PassThrough();
      const stderr = new NodeStream.PassThrough();
      NodeAssert.ok(log);
      log.pipe(stdout);
      log.pipe(stderr);
      stdout.write("stdout\n");
      stderr.write(Buffer.alloc(1024, "x"));
      stderr.end("stderr\n");
      stdout.end();
      await log.close();

      const contents = await NodeFSP.readFile(logPath, "utf8");
      expect(contents).toContain("stdout\n");
      expect(contents).toContain("stderr\n");
      expect(contents).toContain("Dropped 1024 bytes of boot output");
      expect(contents).not.toContain("xxxx");
    });
  });

  it("continues writing after archive publication fails", async () => {
    const { BootServiceLog } = await import("./serviceLog.ts");
    await withLogFixture(async (_root, logPath, manager) => {
      await NodeFSP.mkdir(`${logPath}.1.tmp`);
      const log = await BootServiceLog.open(logPath, [manager.fd], {
        fileBytes: 4,
        pendingBytes: 1024,
      });
      NodeAssert.ok(log);
      log.write("old!new!");
      await log.close();
      expect(await NodeFSP.readFile(logPath, "utf8")).toBe("new!");
    });
  });

  it("leaves history alone when another launcher holds the lease", async () => {
    const { acquireQualifiedRuntimeLock } = await import("./qualifiedRuntime.ts");
    await withLogFixture(async (root, logPath, manager) => {
      await manager.truncate(12 * mib);
      const release = await acquireQualifiedRuntimeLock(root, "service-launcher-lock");
      try {
        expect(await startLauncher(root, "com.jones-code.service.plist", manager.fd)).toBe(1);
        expect((await manager.stat()).size).toBeGreaterThanOrEqual(12 * mib);
        await expect(NodeFSP.stat(`${logPath}.1`)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        release();
      }
    });
  });

  it("bounds the log and records an unreadable service.env failure once", async () => {
    await withLogFixture(async (root, logPath, manager) => {
      await NodeFSP.mkdir(NodePath.join(root, "runtime"), { mode: 0o700 });
      await NodeFSP.mkdir(NodePath.join(root, "service.env"));
      await manager.truncate(12 * mib);
      await manager.writeFile("end of old active log\n");

      expect(await startLauncher(root, "com.jones-code.service.plist", manager.fd)).toBe(1);

      const contents = await NodeFSP.readFile(logPath, "utf8");
      expect((await manager.stat()).size).toBeLessThanOrEqual(10 * mib);
      expect(contents.match(/\[service-launcher\].*EISDIR/g)).toHaveLength(1);
      expect((await NodeFSP.stat(`${logPath}.1`)).size).toBe(10 * mib);
      expect(
        (await NodeFSP.readFile(`${logPath}.1`, "utf8")).endsWith("end of old active log\n"),
      ).toBe(true);
    });
  });

  it.each(["missing", "symlinked", "group-writable"])(
    "refuses a %s recovery directory before creating a launcher lease",
    async (kind) => {
      await withLogFixture(async (root, logPath, manager) => {
        const runtime = NodePath.join(root, "runtime");
        const target = kind === "symlinked" ? NodePath.join(root, "outside-runtime") : runtime;
        if (kind !== "missing") {
          await NodeFSP.mkdir(target, { mode: 0o700 });
          if (kind === "symlinked") await NodeFSP.symlink(target, runtime);
          if (kind === "group-writable") await NodeFSP.chmod(target, 0o770);
        }

        expect(await startLauncher(root, "com.jones-code.service.plist", manager.fd)).toBe(1);

        const contents = await NodeFSP.readFile(logPath, "utf8");
        if (kind === "missing") {
          expect(contents).toContain(
            "Service state is missing and no installed runtime was found.",
          );
          await expect(NodeFSP.lstat(runtime)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(contents).toContain(
            "Service state is missing and retained runtime or recovery evidence requires reconciliation.",
          );
          expect(await NodeFSP.readdir(target)).toEqual([]);
        }
      });
    },
  );

  it("validates the runtime before a Windows console close can write its stop marker", async () => {
    await withLogFixture(async (root, logPath, manager) => {
      const runtime = NodePath.join(root, "runtime");
      const target = NodePath.join(root, "outside-runtime");
      await NodeFSP.mkdir(target, { mode: 0o700 });
      await NodeFSP.symlink(target, runtime);
      const cli = new URL("../../cli/serviceLauncher.ts", import.meta.url).href;
      // Simulate the Windows console close at the first runtime-directory check.
      const script = `
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
const { runServiceLauncherCli } = await import(${JSON.stringify(cli)});
const stdin = new PassThrough();
Object.defineProperty(stdin, "isTTY", { value: true });
Object.defineProperty(process, "stdin", { value: stdin });
Object.defineProperty(process, "platform", { value: "win32" });
const lstat = fs.lstat;
fs.lstat = (file, ...args) => {
  if (file === ${JSON.stringify(runtime)}) stdin.emit("close");
  return lstat(file, ...args);
};
syncBuiltinESMExports();
await runServiceLauncherCli();
`;
      expect(
        await startLauncher(root, undefined, manager.fd, ["--input-type=module", "-e", script]),
      ).toBe(1);
      expect(await NodeFSP.readFile(logPath, "utf8")).toContain(
        "Service state is missing and retained runtime or recovery evidence requires reconciliation.",
      );
      expect(await NodeFSP.readdir(target)).toEqual([]);
    });
  });

  it.each(["systemd", "launchd"])("caps a legacy %s log even on a failed boot", async (system) => {
    await withLogFixture(async (root, logPath, manager) => {
      const unit = system === "systemd" ? "jones-code.service" : "com.jones-code.service.plist";
      const unitDir = system === "systemd" ? ".config/systemd/user" : "Library/LaunchAgents";
      const unitPath = NodePath.join(root, unitDir, unit);
      await NodeFSP.mkdir(NodePath.dirname(unitPath), { recursive: true });
      await NodeFSP.writeFile(
        unitPath,
        system === "systemd"
          ? `[Service]\nStandardOutput=append:${logPath}\nStandardError=append:${logPath}\n`
          : `<plist><dict><key>StandardOutPath</key><string>${logPath}</string><key>StandardErrorPath</key><string>${logPath}</string></dict></plist>`,
      );
      const runtime = NodePath.join(root, "runtime");
      await NodeFSP.mkdir(runtime, { mode: 0o700 });
      const statePath = NodePath.join(runtime, "service-state.json");
      await NodeFSP.writeFile(statePath, "invalid state");
      await manager.truncate(3 * 1024 * mib);
      await manager.writeFile("end of old active log\n");
      const oldArchive = await NodeFSP.open(`${logPath}.1`, "w+");
      try {
        await oldArchive.truncate(50 * mib);
        await oldArchive.write("end of old archive\n", 50 * mib, "utf8");
      } finally {
        await oldArchive.close();
      }

      expect(await startLauncher(root, unit, manager.fd)).toBe(1);
      expect((await NodeFSP.stat(logPath)).size).toBeLessThanOrEqual(10 * mib);
      const contents = await NodeFSP.readFile(logPath, "utf8");
      expect(contents.match(/Service state is invalid or unsupported\./g)).toHaveLength(1);
      expect((await NodeFSP.stat(logPath)).ino).toBe((await manager.stat()).ino);
      for (const [index, tail] of [
        [1, "active log"],
        [2, "archive"],
      ] as const) {
        const file = `${logPath}.${index}`;
        expect((await NodeFSP.stat(file)).size).toBe(10 * mib);
        expect((await NodeFSP.readFile(file, "utf8")).endsWith(`end of old ${tail}\n`)).toBe(true);
      }
      await expect(NodeFSP.stat(`${logPath}.1.tmp`)).rejects.toMatchObject({ code: "ENOENT" });

      const selected = NodePath.join(runtime, "versions", "1.0.0");
      await NodeFSP.mkdir(selected, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(selected, ".install-complete"), "1.0.0\n");
      await NodeFSP.writeFile(
        NodePath.join(selected, "t3"),
        `#!${process.execPath}\nrequire("node:fs").writeSync(1, "child-stdout\\n");\nrequire("node:fs").writeSync(2, "child-stderr\\n");\nprocess.exit(7);\n`,
        { mode: 0o755 },
      );
      await NodeFSP.writeFile(statePath, JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }));
      expect(await startLauncher(root, unit, manager.fd)).toBe(1);
      const next = await NodeFSP.readFile(logPath, "utf8");
      expect(next).toContain("child-stdout\n");
      expect(next).toContain("child-stderr\n");
      expect(next).toContain("Active child exited unexpectedly (7).");
    });
  });
});
