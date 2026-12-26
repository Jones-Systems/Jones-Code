/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- real child processes prove what a launch keeps.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect, it } from "@effect/vitest";
import { afterAll, beforeAll, describe, vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { spawnNative } from "../../process/launchedChild.ts";
import * as ProcessLauncher from "../../process/ProcessLauncher.ts";
import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import {
  atNormalPriority,
  layerAgentScope,
  layerSpawner,
  type PriorityHost,
  ServerNice,
} from "./macWorkloadPriority.ts";
import { controlCommand, layer, placeCommand } from "./processPlacementSpawner.ts";
import { placementCommand, type ProcessPlacementBinding } from "./processPlacement.ts";

vi.mock("./processPlacement.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./processPlacement.ts")>();
  return { ...original, placementCommand: vi.fn(original.placementCommand) };
});

it("preserves disabled command identity, pipeline options and streams", () => {
  const command = ChildProcess.pipeTo(
    ChildProcess.make("one", ["argument"], {
      cwd: "/workspace",
      env: { KEY: "value" },
      shell: "/bin/sh",
    }),
    ChildProcess.make("two"),
    { from: "stderr" },
  );
  expect(placeCommand(command, undefined)).toBe(command);
});

it.effect("fails required placement before the platform spawner executes a provider payload", () =>
  Effect.gen(function* () {
    let spawned = false;
    const underlying = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawned = true;
          throw new Error("payload must not execute");
        }),
      ),
    );
    const binding: ProcessPlacementBinding = {
      version: 1,
      helperPath: "/missing/t3-placement-helper",
      helperSha256: "a".repeat(64),
      helperDevice: "1",
      helperInode: "10",
      control: { path: "/sys/fs/cgroup/missing/control", device: "0", inode: "1" },
      workload: { path: "/sys/fs/cgroup/missing/workload", device: "0", inode: "2" },
    };
    const exit = yield* Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* spawner.spawn(ChildProcess.make("provider-sentinel"));
    }).pipe(
      Effect.scoped,
      Effect.provide(layer(binding).pipe(Layer.provide(underlying))),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.exit,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(spawned).toBe(false);
  }),
);

it("places both pipeline payloads and preserves options with an explicit telemetry control role", () => {
  const binding: ProcessPlacementBinding = {
    version: 1,
    helperPath: "/bound/helper",
    helperSha256: "a".repeat(64),
    helperDevice: "1",
    helperInode: "10",
    control: { path: "/sys/fs/cgroup/bound/control", device: "1", inode: "2" },
    workload: { path: "/sys/fs/cgroup/bound/workload", device: "1", inode: "3" },
  };
  const fakePlacement = vi.mocked(placementCommand).mockImplementation((command, args, role) => ({
    command: binding.helperPath,
    args: [role!, command, ...args],
  }));
  try {
    const options = { cwd: "/workspace", env: { KEY: "value" }, shell: "/bin/sh" } as const;
    const pipeline = ChildProcess.pipeTo(
      ChildProcess.make("git", ["status"], options),
      controlCommand(ChildProcess.make("telemetry", ["--bounded"])),
      { from: "stderr" },
    );
    const placed = placeCommand(pipeline, binding);
    expect(placed._tag).toBe("PipedCommand");
    if (placed._tag !== "PipedCommand") throw new Error("expected pipeline");
    expect(placed.options).toEqual(pipeline.options);
    expect(placed.left._tag).toBe("StandardCommand");
    if (placed.left._tag !== "StandardCommand" || placed.right._tag !== "StandardCommand")
      throw new Error("expected payload commands");
    expect(placed.left.command).toBe(binding.helperPath);
    expect(placed.left.args).toEqual(["workload", "/bin/sh", "-c", "git status"]);
    expect(placed.left.options).toEqual({ ...options, shell: false });
    expect(placed.right.args).toEqual(["control", "telemetry", "--bounded"]);
  } finally {
    fakePlacement.mockRestore();
  }
});

it.effect("v2 scopes git and pipeline payloads and owns their captured cleanup", () => {
  const binding: ProcessPlacementBinding = {
    version: 2,
    workloadMode: "systemd-descendant",
    helperPath: "/bound/helper",
    helperSha256: "a".repeat(64),
    helperDevice: "1",
    helperInode: "2",
    control: { path: "/sys/fs/cgroup/app/control", device: "1", inode: "3" },
    workload: { path: "/sys/fs/cgroup/app/workload", device: "1", inode: "4" },
  };
  const wrapped: string[] = [];
  let stopped = 0;
  let received: ChildProcess.Command | undefined;
  const scope = {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args }: { command: string; args: ReadonlyArray<string> }) => {
      wrapped.push(command);
      return Effect.succeed({
        command: "/synthetic/systemd-run",
        args: ["--", command, ...args],
        stop: Effect.sync(() => {
          stopped += 1;
        }),
      });
    },
  };
  const underlying = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      received = command;
      return Effect.die("captured synthetic spawn");
    }),
  );
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.spawn(
        ChildProcess.pipeTo(
          ChildProcess.make("git", ["status"]),
          ChildProcess.make("/bin/sh", ["-c", "inner-systemd-scope"]),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layer(binding).pipe(
          Layer.provide(underlying),
          Layer.provide(Layer.succeed(AgentScope, scope)),
        ),
      ),
      Effect.exit,
    );
    expect(wrapped).toEqual(["git", "/bin/sh"]);
    expect(received?._tag).toBe("PipedCommand");
    expect(stopped).toBe(2);
  });
});

const NICE = "/usr/bin/nice";
// The ES module namespace is read-only; syncBuiltinESMExports copies changes made here.
const requireBuiltin = NodeModule.createRequire(import.meta.url);
const mutableOS = requireBuiltin("node:os") as typeof NodeOS;
const mutableFS = requireBuiltin("node:fs") as typeof NodeFS;
const onMac = HostProcess.Platform.defaultValue() === "darwin";
let root = "";
let bundle = "";
const executable = (path: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return path;
};
beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mac-priority-")));
  bundle = NodePath.join(root, "Jones Code.app", "Contents");
  for (const name of ["git", "claude", "codex", "tool"]) executable(NodePath.join(root, name));
  executable(NodePath.join(bundle, "Resources", "agent"));
  NodeFS.symlinkSync(
    NodePath.join(bundle, "Resources", "agent"),
    NodePath.join(root, "linked-agent"),
  );
  NodeFS.writeFileSync(NodePath.join(root, "plain"), "", { mode: 0o644 });
});
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const host = (nice: number, platform: NodeJS.Platform = "darwin"): PriorityHost => ({
  platform,
  execPath: NodePath.join(
    bundle,
    "Frameworks",
    "Jones Code Helper.app",
    "Contents",
    "MacOS",
    "Jones Code Helper",
  ),
  nice: () => nice,
});

describe("atNormalPriority", () => {
  const launch = (command: string, nice = -15, env: Record<string, string> = {}) => {
    const input = { command, args: ["--flag", "a b"] };
    return {
      input,
      result: atNormalPriority(input, { env: { PATH: root, ...env }, cwd: root }, host(nice)),
    };
  };

  it("cancels exactly the server's negative nice value and keeps every argument", () => {
    expect(launch("tool").result).toEqual({
      command: NICE,
      args: ["-n", "15", "tool", "--flag", "a b"],
    });
    expect(launch("./tool", -20).result.args.slice(0, 3)).toEqual(["-n", "20", "./tool"]);
  });

  it("changes nothing at 0 or above, or on another platform", () => {
    for (const nice of [0, 5, 20]) {
      const { input, result } = launch("tool", nice);
      expect(result).toBe(input);
    }
    const input = { command: "tool", args: [] };
    expect(atNormalPriority(input, { env: { PATH: root } }, host(-15, "linux"))).toBe(input);
  });

  it("never raises a launch twice", () => {
    const { result } = launch("tool");
    expect(atNormalPriority(result, { env: { PATH: root }, cwd: root }, host(-15))).toBe(result);
  });

  it("leaves launches that would fail to report their own error", () => {
    for (const command of ["missing", "plain", "./missing"]) {
      const { input, result } = launch(command);
      expect(result).toBe(input);
    }
    const input = { command: "tool", args: [] };
    const cwd = NodePath.join(root, "gone");
    expect(atNormalPriority(input, { env: { PATH: root }, cwd }, host(-15))).toBe(input);
  });

  it("still starts the workload when its priority cannot be read or changed", () => {
    const input = { command: "tool", args: [] };
    const options = { env: { PATH: root }, cwd: root };
    const unreadable = () => {
      throw new Error("getpriority failed");
    };
    expect(atNormalPriority(input, options, { ...host(-15), nice: unreadable })).toBe(input);

    const { accessSync } = mutableFS;
    vi.spyOn(mutableFS, "accessSync").mockImplementation((path, mode) => {
      if (path === NICE) throw new Error("ENOENT");
      accessSync(path, mode);
    });
    NodeModule.syncBuiltinESMExports();
    try {
      expect(atNormalPriority(input, options, host(-15))).toBe(input);
    } finally {
      vi.restoreAllMocks();
      NodeModule.syncBuiltinESMExports();
    }
    expect(atNormalPriority(input, options, host(-15))).toMatchObject({ command: NICE });
  });

  it("leaves executables in the server's own app bundle, also through a link", () => {
    for (const command of [NodePath.join(bundle, "Resources", "agent"), "linked-agent"]) {
      const { input, result } = launch(command);
      expect(result).toBe(input);
    }
  });

  it("leaves an environment whose DYLD variables a system binary would drop", () => {
    const { input, result } = launch("tool", -15, { DYLD_LIBRARY_PATH: "/lib" });
    expect(result).toBe(input);
  });
});

const priority = (nice: number) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "darwin"),
    Layer.succeed(HostProcess.ExecutablePath, host(nice).execPath),
    Layer.succeed(HostProcess.Environment, { PATH: root }),
    Layer.succeed(ServerNice, () => nice),
  );

it.effect("raises Git, shells, agents' terminals and provider CLIs, not in-app helpers", () => {
  const spawned: Array<ChildProcess.Command> = [];
  const recorder = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      spawned.push(command);
      return Effect.never;
    }),
  );
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const send = Effect.fnUntraced(function* (command: ChildProcess.Command) {
      spawned.length = 0;
      yield* spawner
        .spawn(command)
        .pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));
      return spawned[0];
    });
    const options = { env: { PATH: root }, cwd: root };
    for (const name of ["git", "claude", "codex"]) {
      expect(yield* send(ChildProcess.make(name, ["x"], options))).toMatchObject({
        command: NICE,
        args: ["-n", "15", name, "x"],
        options: { ...options, shell: false },
      });
    }
    expect(
      yield* send(ChildProcess.make("tool && tool", [], { ...options, shell: true })),
    ).toMatchObject({ command: NICE, args: ["-n", "15", "/bin/sh", "-c", "tool && tool"] });
    expect(
      yield* send(
        ChildProcess.make("tool", [], { cwd: root, env: { PATH: root, T3CODE_THREAD_ID: "t" } }),
      ),
    ).toMatchObject({ command: NICE });
    const helper = ChildProcess.make("tool", [], options);
    expect(yield* send(helper)).toBe(helper);
    expect(
      yield* send(ChildProcess.pipeTo(ChildProcess.make("git", [], options), helper)),
    ).toMatchObject({ left: { command: NICE }, right: { command: "tool" } });
  }).pipe(
    Effect.scoped,
    Effect.provide(layerSpawner.pipe(Layer.provide(recorder), Layer.provide(priority(-15)))),
  );
});

it.effect("raises AgentScope launches and keeps the rest of the service", () => {
  const underlying = {
    ...AgentScope.defaultValue(),
    processes: { roots: new Map(), register: () => () => {} },
  };
  const scopeLayer = (nice: number) =>
    layerAgentScope.pipe(
      Layer.provide(Layer.succeed(AgentScope, underlying)),
      Layer.provide(priority(nice)),
    );
  const wrap = (name: string) =>
    Effect.flatMap(AgentScope, (scope) => scope.wrap({ command: "tool", args: ["x"], name }));
  return Effect.gen(function* () {
    for (const name of ["claude", "terminal", "mcp"]) {
      expect(yield* wrap(name)).toEqual({ command: NICE, args: ["-n", "15", "tool", "x"] });
    }
    for (const name of ["server-compute-0", "preview-browser"]) {
      expect(yield* wrap(name)).toEqual({ command: "tool", args: ["x"] });
    }
    expect((yield* AgentScope).processes).toBe(underlying.processes);
  }).pipe(
    Effect.provide(scopeLayer(-15)),
    Effect.andThen(
      wrap("claude").pipe(
        Effect.tap((launch) =>
          Effect.sync(() => expect(launch).toEqual({ command: "tool", args: ["x"] })),
        ),
        Effect.provide(scopeLayer(0)),
      ),
    ),
  );
});

// Raising needs no privilege but a negative start does, so the server is only said to be at -5:
// its real child must then start 5 above this process, whatever that is.
const REPORT = "ps -o nice= -p $$; /bin/sh -c 'ps -o nice= -p $$'";
const expected = Math.min(NodeOS.getPriority() + 5, onMac ? 20 : 19);
const numbers = (text: string) => text.trim().split(/\s+/).map(Number);

describe("real processes", () => {
  const spawner = ProcessLauncher.layerServer.pipe(
    Layer.provide(priority(-5)),
    Layer.provideMerge(NodeServices.layer),
  );

  it.live("starts the workload and its children raised, with its own status and streams", () =>
    Effect.gen(function* () {
      const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
        ChildProcess.make(`${REPORT}; echo $$; cat; echo err >&2; exit 7`, [], {
          shell: true,
          stdin: Stream.make(new TextEncoder().encode("42")),
        }),
      );
      const [stdout, stderr] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
        ],
        { concurrency: 2 },
      );
      expect(numbers(stdout)).toEqual([expected, expected, Number(child.pid), 42]);
      expect(stderr).toBe("err\n");
      expect(Number(yield* child.exitCode)).toBe(7);
    }).pipe(Effect.scoped, Effect.provide(spawner)),
  );

  it.skipIf(!onMac)("keeps the pid, process group and signal of a native launch", async () => {
    vi.spyOn(mutableOS, "getPriority").mockReturnValue(-5);
    NodeModule.syncBuiltinESMExports();
    try {
      const child = spawnNative("/bin/sh", ["-c", `${REPORT}; ps -o pgid= -p $$; exec cat`], {
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let output = "";
      child.stdout!.on("data", (chunk) => (output += String(chunk)));
      await vi.waitFor(() => expect(numbers(output)).toHaveLength(3));
      expect(numbers(output)).toEqual([expected, expected, child.pid]);
      const exit = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve([code, signal])),
      );
      process.kill(-child.pid!, "SIGTERM");
      expect(await exit).toEqual([null, "SIGTERM"]);
    } finally {
      vi.restoreAllMocks();
      NodeModule.syncBuiltinESMExports();
    }
  });

  it.live.skipIf(!onMac)("keeps terminal behaviour", () =>
    Effect.gen(function* () {
      const launch = atNormalPriority(
        { command: "/bin/sh", args: ["-c", `${REPORT}; stty size; ps -o tpgid= -p $$; exit 7`] },
        {},
        host(-5),
      );
      const pty = yield* (yield* PtyAdapter.PtyAdapter).spawn({
        shell: launch.command,
        args: [...launch.args],
        cwd: root,
        cols: 91,
        rows: 17,
        env: { PATH: "/usr/bin:/bin" },
      });
      let output = "";
      pty.onData((data) => (output += data));
      const exit = yield* Effect.promise(
        () => new Promise<{ exitCode: number }>((resolve) => pty.onExit(resolve)),
      );
      expect(exit.exitCode).toBe(7);
      expect(numbers(output)).toEqual([expected, expected, 17, 91, pty.pid]);
    }).pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provide(NodeServices.layer)))),
  );
});
