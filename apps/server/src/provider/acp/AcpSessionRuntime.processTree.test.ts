// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const identity = (
  pid: number,
  ppid: number,
  pgid: number,
  sid: number,
  startTime = String(pid),
  state = "S",
): AcpSessionRuntime.AcpPosixProcessIdentity => ({
  executable: `/proc/${pid}/exe`,
  pgid,
  pid,
  ppid,
  sid,
  startTime,
  state,
});

function makeController(input: {
  readonly processes: ReadonlyArray<AcpSessionRuntime.AcpPosixProcessIdentity>;
  readonly onProcess?: (
    processes: Map<number, AcpSessionRuntime.AcpPosixProcessIdentity>,
    pid: number,
    signal: NodeJS.Signals,
  ) => void;
}) {
  const processes = new Map(input.processes.map((process) => [process.pid, process]));
  const signals: Array<string> = [];
  const controller: AcpSessionRuntime.AcpPosixProcessTreeController = {
    childPidsOf: (pid) =>
      [...processes.values()]
        .filter((process) => process.ppid === pid)
        .map((process) => process.pid),
    childrenOf: (pid) => [...processes.values()].filter((process) => process.ppid === pid),
    identity: (pid) => processes.get(pid),
    snapshot: () => [...processes.values()],
    signalProcess: (pid, signal) => {
      signals.push(`process:${pid}:${signal}`);
      if (input.onProcess) return input.onProcess(processes, pid, signal);
      processes.delete(pid);
    },
  };
  return { controller, processes, signals };
}

const server = () => identity(process.pid, 1, process.pid, process.pid, "server");

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Notifications only: no timer or repeated scheduler turns. Initial read after
// subscription covers publication before the test begins awaiting the file.
const waitForPublishedPid = (path: string) =>
  Effect.callback<number>((resume) => {
    const read = () => {
      try {
        const pid = Number(NodeFS.readFileSync(path, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 1) finish(Effect.succeed(pid));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") finish(Effect.die(error));
      }
    };
    const watcher = NodeFS.watch(NodePath.dirname(path), (_event, filename) => {
      if (filename === null || filename.toString() === NodePath.basename(path)) read();
    });
    const close = () => {
      watcher.removeAllListeners();
      watcher.close();
    };
    const finish: typeof resume = (result) => {
      close();
      resume(result);
    };
    watcher.on("error", (error) => finish(Effect.die(error)));
    read();
    return Effect.sync(close);
  }).pipe(Effect.timeout("2 seconds"));

// Exercise the real shell wrapper against an owned regular file. Membership is
// read only to satisfy its verification; this fixture never creates, joins or
// sweeps a kernel cgroup. Termination callbacks model only explicitly owned PIDs.
function makeFixtureLease(
  scratch: string,
  ownedPids: () => ReadonlyArray<number> = () => [],
): AcpSessionRuntime.AcpLinuxCgroupLease {
  const path = NodeFS.mkdtempSync(NodePath.join(scratch, "lease-"));
  NodeFS.writeFileSync(NodePath.join(path, "cgroup.procs"), "");
  const relativePath = AcpSessionRuntime.parseUnifiedCgroupPath(
    NodeFS.readFileSync("/proc/self/cgroup", "utf8"),
  );
  if (relativePath === undefined) throw new Error("Missing unified membership for wrapper fixture");
  return {
    path,
    relativePath,
    contains: (pid) => ownedPids().includes(pid),
    exists: () => NodeFS.existsSync(path),
    populated: () => ownedPids().some(processExists),
    kill: () => {
      for (const pid of ownedPids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    },
    remove: () => NodeFS.rmSync(path, { recursive: true, force: true }),
  };
}

describe("terminatePosixOwnedProcessTree", () => {
  it("contains a packaged-runtime command without requiring cgroup delegation", () => {
    if (HostProcess.Platform.defaultValue() !== "linux") return;
    const scratchRoot = NodePath.join(process.cwd(), "tmp");
    NodeFS.mkdirSync(scratchRoot, { recursive: true });
    const scratch = NodeFS.mkdtempSync(NodePath.join(scratchRoot, "acp-cgroup-wrapper-fake-"));
    const leasePath = NodePath.join(scratch, "lease with spaces");
    const outputPath = NodePath.join(scratch, "argv output");
    NodeFS.mkdirSync(leasePath);
    NodeFS.writeFileSync(NodePath.join(leasePath, "cgroup.procs"), "");
    const relativePath = AcpSessionRuntime.parseUnifiedCgroupPath(
      NodeFS.readFileSync("/proc/self/cgroup", "utf8"),
    );
    expect(relativePath).toBeDefined();
    const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
      contains: () => false,
      exists: () => true,
      path: leasePath,
      relativePath: relativePath!,
      kill: () => undefined,
      populated: () => false,
      remove: () => undefined,
    };
    const packagedExecPath = vi.spyOn(process, "execPath", "get").mockReturnValue("/bin/sh");
    try {
      const wrapped = AcpSessionRuntime.wrapCommandForLinuxCgroup(lease, "/bin/sh", [
        "-c",
        'printf "%s\\n" "$0" "$1" "$2" "$3" "${ELECTRON_RUN_AS_NODE-}" "${T3_ACP_CGROUP_WRAPPER-}" > "$4"',
        "packaged-target",
        "space value",
        "single'quote",
        'double"quote',
        outputPath,
      ]);
      const result = NodeChildProcess.spawnSync(wrapped.command, wrapped.args, {
        encoding: "utf8",
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3_ACP_CGROUP_WRAPPER: "1",
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(NodeFS.readFileSync(outputPath, "utf8")).toBe(
        "packaged-target\nspace value\nsingle'quote\ndouble\"quote\n\n\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(leasePath, "cgroup.procs"), "utf8")).toMatch(
        /^\d+\n$/,
      );

      const mismatch = AcpSessionRuntime.wrapCommandForLinuxCgroup(
        { ...lease, relativePath: "/not-the-current-cgroup" },
        "/bin/sh",
        ["-c", 'printf executed > "$0"', outputPath],
      );
      NodeFS.rmSync(outputPath);
      const mismatchResult = NodeChildProcess.spawnSync(mismatch.command, mismatch.args, {
        encoding: "utf8",
      });
      expect(mismatchResult.status, mismatchResult.stderr).toBe(126);
      expect(NodeFS.existsSync(outputPath)).toBe(false);

      const missingTarget = AcpSessionRuntime.wrapCommandForLinuxCgroup(
        lease,
        "/nonexistent-t3-probe",
        [],
      );
      const missingTargetResult = NodeChildProcess.spawnSync(
        missingTarget.command,
        missingTarget.args,
        {
          encoding: "utf8",
        },
      );
      expect(missingTargetResult.status, missingTargetResult.stderr).toBe(125);
      // dash runs EXIT traps after failed exec; bash does not, so exercise both.
      const missingTargetBash = NodeChildProcess.spawnSync("bash", missingTarget.args, {
        encoding: "utf8",
      });
      if ((missingTargetBash.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        expect(missingTargetBash.status, missingTargetBash.stderr).toBe(125);
        expect(missingTargetBash.stderr).toContain("/nonexistent-t3-probe");
      }
    } finally {
      packagedExecPath.mockRestore();
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.live("synthetic lease kills a post-TERM double fork and preserves a sentinel", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const scratchRoot = NodePath.join(process.cwd(), "tmp");
      NodeFS.mkdirSync(scratchRoot, { recursive: true });
      const scratch = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(scratchRoot, "acp-cgroup-kill-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      let detachedChildPid: number | undefined;
      let firstLease = true;
      const controller: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => {
          const ownsChild = firstLease;
          firstLease = false;
          return makeFixtureLease(scratch, () =>
            ownsChild && detachedChildPid !== undefined ? [detachedChildPid] : [],
          );
        },
      };
      const lease = controller.create()!;
      // The host/test process and unrelated sentinel are never fixture members.
      expect(lease.contains(process.pid)).toBe(false);
      const readyPath = NodePath.join(scratch, "ready");
      const childPath = NodePath.join(scratch, "child");
      const sentinelProgram = "setInterval(() => {}, 1000);";
      // The child can start after cancellation but before it publishes its PID.
      // Tie its lifetime to the fixture directory, which is removed on every
      // scope exit. Subscribe before checking, including the already-removed case.
      const childProgram = [
        'const fs = require("node:fs");',
        `const scratch = ${JSON.stringify(scratch)};`,
        "let watcher;",
        "const stop = () => { watcher?.close(); process.exit(0); };",
        "try { watcher = fs.watch(scratch, () => { if (!fs.existsSync(scratch)) stop(); }); } catch { stop(); }",
        "watcher.on('error', stop);",
        "if (!fs.existsSync(scratch)) stop();",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const launcherProgram = [
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        "const child = cp.spawn(process.execPath, ['-e', process.argv[2]], { detached: true, stdio: 'ignore' });",
        "fs.writeFileSync(process.argv[1], String(child.pid));",
        "child.unref();",
      ].join("\n");
      const providerProgram = [
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        "process.on('SIGTERM', () => {",
        "  const launcher = cp.spawn(process.execPath, ['-e', process.argv[3], process.argv[2], process.argv[4]], { detached: true, stdio: 'ignore' });",
        "  launcher.unref();",
        "  process.exit(0);",
        "});",
        "fs.writeFileSync(process.argv[1], String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const wrapped = AcpSessionRuntime.wrapCommandForLinuxCgroup(lease, process.execPath, [
        "-e",
        providerProgram,
        readyPath,
        childPath,
        launcherProgram,
        childProgram,
      ]);
      const provider = NodeChildProcess.spawn(wrapped.command, wrapped.args, {
        detached: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", T3_ACP_CGROUP_WRAPPER: "1" },
        stdio: "ignore",
      });
      provider.unref();
      const sentinel = NodeChildProcess.spawn(process.execPath, ["-e", sentinelProgram], {
        detached: true,
        stdio: "ignore",
      });
      sentinel.unref();
      try {
        yield* waitForPublishedPid(readyPath);
        process.kill(provider.pid!, "SIGTERM");
        detachedChildPid = yield* waitForPublishedPid(childPath);
        expect(processExists(detachedChildPid)).toBe(true);
        expect(lease.contains(detachedChildPid)).toBe(true);
        expect(lease.contains(sentinel.pid!)).toBe(false);
        yield* AcpSessionRuntime.terminateLinuxCgroupLease(lease);
        expect(processExists(sentinel.pid!)).toBe(true);
        // The real terminator has already observed this lease empty before
        // removing it. Keep the PID absence postcondition explicit at return.
        expect(processExists(detachedChildPid)).toBe(false);
        expect(NodeFS.existsSync(lease.path)).toBe(false);

        const replacement = controller.create();
        expect(replacement?.path).not.toBe(lease.path);
        if (replacement !== undefined) {
          expect(replacement.contains(detachedChildPid)).toBe(false);
          expect(replacement.populated()).toBe(false);
          NodeFS.mkdirSync(NodePath.join(replacement.path, "nested"));
          yield* AcpSessionRuntime.terminateLinuxCgroupLease(replacement);
          expect(NodeFS.existsSync(replacement.path)).toBe(false);
        }
      } finally {
        yield* AcpSessionRuntime.terminateLinuxCgroupLease(lease).pipe(Effect.ignore);
        yield* Effect.sync(() => {
          try {
            process.kill(-provider.pid!, "SIGKILL");
          } catch {}
          try {
            process.kill(-sentinel.pid!, "SIGKILL");
          } catch {}
          if (detachedChildPid !== undefined && processExists(detachedChildPid)) {
            try {
              process.kill(detachedChildPid, "SIGKILL");
            } catch {}
          }
        });
      }
    }).pipe(Effect.scoped),
  );

  it.live("re-kills repopulated cgroups and verifies root removal after retryable errors", () =>
    Effect.gen(function* () {
      let exists = true;
      let killCalls = 0;
      let populated = false;
      let removeCalls = 0;
      const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
        contains: () => false,
        exists: () => exists,
        path: "/test/t3-acp-repopulation",
        relativePath: "/test/t3-acp-repopulation",
        kill: () => {
          killCalls += 1;
          populated = false;
        },
        populated: () => populated,
        remove: () => {
          removeCalls += 1;
          if (removeCalls === 1) {
            populated = true;
            const error = new Error("repopulated") as NodeJS.ErrnoException;
            error.code = "EBUSY";
            throw error;
          }
          if (removeCalls === 2) {
            const error = new Error("nested path vanished") as NodeJS.ErrnoException;
            error.code = "ENOENT";
            throw error;
          }
          exists = false;
        },
      };

      yield* AcpSessionRuntime.terminateLinuxCgroupLease(lease);
      expect(killCalls).toBeGreaterThanOrEqual(3);
      expect(removeCalls).toBe(3);
      expect(exists).toBe(false);
      yield* AcpSessionRuntime.terminateLinuxCgroupLease(lease);
      expect(removeCalls).toBe(3);
    }),
  );

  it.live("reports persistent retryable removal failures as removal failures", () =>
    Effect.gen(function* () {
      const removeError = Object.assign(new Error("cgroup remains busy"), {
        code: "EBUSY",
      });
      const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
        contains: () => false,
        exists: () => true,
        path: "/test/t3-acp-busy",
        relativePath: "/test/t3-acp-busy",
        kill: () => undefined,
        populated: () => false,
        remove: () => {
          throw removeError;
        },
      };

      const error = yield* Effect.flip(AcpSessionRuntime.terminateLinuxCgroupLease(lease));
      expect(error.detail).toBe("Failed to remove ACP cgroup /test/t3-acp-busy");
      expect(error.cause).toBe(removeError);
    }),
  );

  it("sends TERM only to the exact captured root while it remains in the child cgroup", () => {
    const fixture = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    const ownedRoot: AcpSessionRuntime.AcpOwnedPosixProcess = {
      ...identity(100, process.pid, 100, 100, "owned"),
      parentExecutable: server().executable,
      parentStartTime: server().startTime,
    };
    const root: AcpSessionRuntime.AcpPosixOwnershipRoot = {
      captureAttempted: true,
      value: ownedRoot,
    };
    const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
      contains: () => true,
      exists: () => true,
      path: "/test/t3-acp-root",
      relativePath: "/test/t3-acp-root",
      kill: () => undefined,
      populated: () => true,
      remove: () => undefined,
    };
    AcpSessionRuntime.signalLinuxCgroupRootTerm({ controller: fixture.controller, lease, root });
    expect(fixture.signals).toEqual(["process:100:SIGTERM"]);

    const reused = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "reused")],
    });
    AcpSessionRuntime.signalLinuxCgroupRootTerm({ controller: reused.controller, lease, root });
    expect(reused.signals).toEqual([]);

    const migrated = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    AcpSessionRuntime.signalLinuxCgroupRootTerm({
      controller: migrated.controller,
      lease: { ...lease, contains: () => false },
      root,
    });
    expect(migrated.signals).toEqual([]);
  });

  it.live("terminates nested owned groups bottom-up and catches a TERM fork race", () =>
    Effect.gen(function* () {
      let forked = false;
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(115, 110, 115, 110),
          identity(120, 110, 120, 120),
          identity(121, 120, 120, 120),
        ],
        onProcess: (processes, pid, signal) => {
          if (signal === "SIGTERM" && pid === 121 && !forked) {
            forked = true;
            processes.set(122, identity(122, 110, 122, 122));
          }
          processes.delete(pid);
        },
      });

      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(fixture.processes.has(100)).toBe(false);
      expect(fixture.processes.has(122)).toBe(false);
      expect(fixture.signals.indexOf("process:121:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:120:SIGTERM"),
      );
      expect(fixture.signals.indexOf("process:115:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:110:SIGTERM"),
      );
    }),
  );

  it.live("re-admits a still-owned child after PID reuse and never signals the T3 session", () =>
    Effect.gen(function* () {
      const reused = identity(110, 100, 110, 110, "reused");
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110, "owned"),
          identity(120, 100, 120, process.pid),
        ],
        onProcess: (processes, pid) => {
          if (pid === 110) processes.set(110, reused);
          else processes.delete(pid);
        },
      });

      const result = yield* Effect.exit(
        AcpSessionRuntime.terminatePosixOwnedProcessTree({
          controller: fixture.controller,
          grace: 0,
          rootPid: 100,
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      expect(fixture.processes.get(110)).toEqual(reused);
      expect(
        fixture.signals.filter((entry) => entry.startsWith("process:110:")).length,
      ).toBeGreaterThan(0);
      expect(fixture.signals.some((entry) => entry.includes(":120:"))).toBe(false);
    }),
  );

  it.live("does not treat zombie residual entries as teardown survivors", () =>
    Effect.gen(function* () {
      expect(AcpSessionRuntime.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "Z" })).toBe(
        true,
      );
      expect(AcpSessionRuntime.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "S" })).toBe(
        false,
      );
      const withoutState: AcpSessionRuntime.AcpPosixProcessIdentity = {
        executable: "/proc/1/exe",
        pgid: 1,
        pid: 1,
        ppid: 0,
        sid: 1,
        startTime: "1",
      };
      expect(AcpSessionRuntime.posixProcessIsZombie(withoutState)).toBe(false);

      const root = identity(100, process.pid, 100, 100);
      const zombieChild = identity(110, 100, 110, 110, "110", "Z");
      const fixture = makeController({
        processes: [server(), root, zombieChild],
        onProcess: (processes, pid) => {
          // Kill leaves a zombie with the same pid/starttime until reaped.
          const current = processes.get(pid);
          if (current === undefined) return;
          processes.set(pid, { ...current, state: "Z" });
        },
      });
      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });
      expect(fixture.processes.get(100)?.state).toBe("Z");
      expect(fixture.processes.get(110)?.state).toBe("Z");
    }),
  );
});
