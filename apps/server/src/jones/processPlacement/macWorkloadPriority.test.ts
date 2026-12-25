// oxlint-disable effecttsgo/node-builtin-import -- real child processes prove what a launch keeps.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";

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

const NICE = "/usr/bin/nice";
// The ES module namespace is read-only; syncBuiltinESMExports copies changes made here.
const mutableOS = NodeModule.createRequire(import.meta.url)("node:os") as typeof NodeOS;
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
  const layer = (nice: number) =>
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
    Effect.provide(layer(-15)),
    Effect.andThen(
      wrap("claude").pipe(
        Effect.tap((launch) =>
          Effect.sync(() => expect(launch).toEqual({ command: "tool", args: ["x"] })),
        ),
        Effect.provide(layer(0)),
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
