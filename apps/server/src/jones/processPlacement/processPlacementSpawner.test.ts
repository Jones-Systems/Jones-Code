/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as Effect from "effect/Effect";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
