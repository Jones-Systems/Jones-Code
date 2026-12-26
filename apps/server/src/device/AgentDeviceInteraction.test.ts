import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DeviceId } from "@t3tools/contracts/device";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Interaction from "./AgentDeviceInteraction.ts";
import { bindAgentDeviceLauncher } from "./AgentDeviceShim.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";

const target = {
  threadId: ThreadId.make("own-thread"),
  hostId: "remote",
  deviceId: DeviceId.make("ios-device"),
  platform: "ios" as const,
};
const configPath = "/nonexistent-test-config.json";
const agentUdid = "remote-udid";
const keepClaims = () => Effect.void;

const fixture = Effect.fn("AgentDeviceInteraction.test.fixture")(function* (
  bind: DeviceService.AgentDeviceLaunchers["bind"],
) {
  const endpoint = { baseUrl: "http://device.invalid", token: "unused-fixture" };
  const ready: DeviceHost.DeviceHostAgentReady = {
    nodePath: process.execPath,
    hub: { origin: "http://hub.invalid" },
    agentDevice: null,
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run: () => Effect.die("Unexpected host command"),
    devices: {
      list: Effect.succeed({
        devices: [
          {
            id: target.deviceId,
            platform: target.platform,
            name: "Test iPhone",
            version: "27.0",
            booted: true,
            physical: false,
          },
        ],
        detail: undefined,
      }),
      boot: () => Effect.die("Unexpected boot"),
      attach: () => Effect.void,
      shutdown: () => Effect.die("Unexpected shutdown"),
      screenshot: () => Effect.die("Unexpected screenshot"),
      agentEndpoint: () => Effect.succeed({ ...endpoint, agentDeviceId: agentUdid }),
    },
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    id: target.hostId,
    label: "Fixture host",
    summary: Effect.succeed({
      id: target.hostId,
      label: "Fixture host",
      kind: "ssh",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    current: Effect.succeed(ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  };
  return yield* DeviceService.makeWithHosts(
    new Map([[host.id, host]]),
    undefined,
    () => Effect.succeed(configPath),
    undefined,
    { prepare: Effect.void, bind, prune: () => Effect.void },
  );
});

const fixtureServices = Layer.mergeAll(
  ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
  NodeCrypto.layer,
  NodeServices.layer,
);

const cliOutput = (overrides: Partial<ProcessRunner.ProcessRunOutput> = {}) =>
  ({
    timedOut: false,
    code: ChildProcessSpawner.ExitCode(0),
    stdout: JSON.stringify({ success: true, data: {} }),
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
    ...overrides,
  }) satisfies ProcessRunner.ProcessRunOutput;

const missingAppSession = cliOutput({
  code: ChildProcessSpawner.ExitCode(1),
  stdout: JSON.stringify({ success: false, error: { code: "SESSION_NOT_FOUND" } }),
});

it.effect(
  "passes fill text unchanged through the bound Node launcher, including a Windows binding",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "typed-device-" });
      const entryPath = path.join(tmp, "fake-cli.mjs");
      const argvPath = path.join(tmp, "argv.json");
      yield* fs.writeFileString(
        entryPath,
        `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
       console.log(JSON.stringify({ success: true, data: {} }));`,
      );
      const devices = yield* fixture((input) =>
        bindAgentDeviceLauncher({ ...input, entryPath, stateDir: tmp }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.tap((launcher) =>
            Effect.sync(() => expect(launcher).toMatch(/agent-device\.cmd$/)),
          ),
          Effect.orDie,
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      );
      const session = yield* devices.open(target);
      const agent = yield* devices.agentTarget(target);
      for (const value of [
        "--help",
        "--session=wrong",
        "--",
        "",
        "  'quoted' \"double\" $HOME `literal` %PATH% & | 🐈\n",
      ]) {
        yield* Interaction.mutate(
          session,
          { kind: "fill", ref: "@e7-s3", text: value },
          keepClaims,
        ).pipe(Effect.provideService(DeviceService.DeviceService, devices));
        expect(JSON.parse(yield* fs.readFileString(argvPath))).toEqual([
          "fill",
          "--json",
          "--settle",
          "--platform",
          "ios",
          "--udid",
          agentUdid,
          "--config",
          configPath,
          "--session",
          agent.session,
          "--",
          "@e7-s3",
          value,
        ]);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(ProcessRunner.layer, fixtureServices)),
    ),
);

it.effect("requires a valid fresh snapshot after a timed-out input, including after a rebind", () =>
  Effect.gen(function* () {
    let launches = 0;
    const devices = yield* fixture(() => Effect.succeed("/bound/agent-device"));
    let live = yield* devices.open(target);
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.sync(() => {
          launches++;
          input.onSpawn?.();
          if (launches === 2) return missingAppSession;
          const body =
            launches === 3
              ? { nodes: "bad" }
              : {
                  refsGeneration: 3,
                  nodes: [{ ref: "e7", kind: "Button", label: "Save" }],
                };
          return cliOutput({
            timedOut: launches === 1,
            code: launches === 1 ? null : ChildProcessSpawner.ExitCode(0),
            stdout: JSON.stringify({ success: true, data: body }),
          });
        }),
    });
    yield* Effect.gen(function* () {
      const press = () => Interaction.mutate(live, { kind: "press", ref: "@e7-s3" }, keepClaims);
      expect((yield* Effect.flip(press())).message).toMatch(/timed out.*unknown.*device_snapshot/);
      live = yield* devices.open(target);
      expect((yield* Effect.flip(press())).message).toMatch(/prior device action.*unknown/);
      expect(launches).toBe(1);
      expect((yield* Effect.flip(Interaction.snapshot(live, keepClaims))).message).toContain(
        "prior action remains unconfirmed",
      );
      expect((yield* Effect.flip(press())).message).toContain("device_snapshot");
      expect((yield* Effect.flip(Interaction.snapshot(live, keepClaims))).message).toMatch(
        /invalid accessibility snapshot/,
      );
      expect((yield* Effect.flip(press())).message).toContain("device_snapshot");
      expect(yield* Interaction.snapshot(live, keepClaims)).toEqual({
        hostId: target.hostId,
        deviceId: target.deviceId,
        text: '@e7-s3 Button "Save"',
        refs: ["@e7-s3"],
        truncated: false,
      });
      yield* press();
      expect(launches).toBe(5);
    }).pipe(
      Effect.provideService(DeviceService.DeviceService, devices),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );
  }).pipe(Effect.provide(fixtureServices)),
);

it.effect("allows another app launch when a timed-out launch left no app session", () =>
  Effect.gen(function* () {
    const devices = yield* fixture(() => Effect.succeed("/bound/agent-device"));
    const session = yield* devices.open(target);
    let launches = 0;
    yield* Effect.gen(function* () {
      const open = Interaction.mutate(session, { kind: "open", appId: "test.app" }, keepClaims);
      expect((yield* Effect.flip(open)).message).toContain("timed out");
      expect((yield* Effect.flip(open)).message).toContain("unknown effect");
      expect((yield* Effect.flip(Interaction.snapshot(session, keepClaims))).message).toContain(
        "No app session is open. Start one with device_open_app.",
      );
      yield* open;
      expect(launches).toBe(3);
    }).pipe(
      Effect.provideService(DeviceService.DeviceService, devices),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) =>
          Effect.sync(() => {
            input.onSpawn?.();
            launches++;
            if (launches === 1) return cliOutput({ timedOut: true, code: null });
            return launches === 2 ? missingAppSession : cliOutput();
          }),
      }),
    );
  }).pipe(Effect.provide(fixtureServices)),
);

it.effect.each(["host", "device"] as const)(
  "clears the input fence on a $0 close and reopen",
  (scope) =>
    Effect.gen(function* () {
      const devices = yield* fixture(() => Effect.succeed("/bound/agent-device"));
      let launches = 0;
      yield* Effect.gen(function* () {
        const session = yield* devices.open(target);
        const press = Interaction.mutate(session, { kind: "press", ref: "@e7-s3" }, keepClaims);
        expect((yield* Effect.flip(press)).message).toContain("timed out");
        expect((yield* Effect.flip(press)).message).toContain("unknown effect");
        yield* Interaction.close({
          threadId: target.threadId,
          hostId: target.hostId,
          ...(scope === "device" ? { deviceId: session.deviceId } : {}),
        });
        const reopened = yield* devices.open(target);
        yield* Interaction.mutate(reopened, { kind: "open", appId: "test.app" }, keepClaims);
        expect(launches).toBe(2);
      }).pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.sync(() => {
              input.onSpawn?.();
              return ++launches === 1 ? cliOutput({ timedOut: true, code: null }) : cliOutput();
            }),
        }),
      );
    }).pipe(Effect.provide(fixtureServices)),
);

it.effect("includes bounded launcher stderr when the launcher returns an invalid result", () =>
  Effect.gen(function* () {
    const devices = yield* fixture(() => Effect.succeed("/bound/agent-device"));
    const session = yield* devices.open(target);
    const error = yield* Effect.flip(Interaction.snapshot(session, keepClaims)).pipe(
      Effect.provideService(DeviceService.DeviceService, devices),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () =>
          Effect.succeed(
            cliOutput({
              code: ChildProcessSpawner.ExitCode(1),
              stdout: "invalid JSON",
              stderr: `Launcher missing its binding. ${"x".repeat(1_200)} end of stderr`,
            }),
          ),
      }),
    );
    expect(error.message).toContain("Launcher stderr: Launcher missing its binding.");
    expect(error.message).toMatch(/x…$/);
    expect(error.message).not.toContain("end of stderr");
  }).pipe(Effect.provide(fixtureServices)),
);

it.effect("rejects stale or closed sessions and other thread claims before spawning", () =>
  Effect.gen(function* () {
    const devices = yield* fixture(() => Effect.succeed("/bound/agent-device"));
    const beforeClose = yield* devices.open(target);
    yield* devices.close(target);
    yield* Effect.gen(function* () {
      const closed = yield* Effect.flip(Interaction.snapshot(beforeClose, keepClaims));
      expect(closed.message).toMatch(/session closed or changed/);
      const reopened = yield* devices.open(target);
      const stale = yield* Effect.flip(Interaction.snapshot(beforeClose, keepClaims));
      expect(stale.message).toMatch(/session closed or changed/);
      const otherThread = { ...target, threadId: ThreadId.make("other-thread") };
      yield* devices.open(otherThread);
      const agent = yield* devices.agentTarget(otherThread);
      yield* devices.agentLauncher({
        ...otherThread,
        targetArgs: ["--session", agent.session],
      });
      const claimed = yield* Effect.flip(Interaction.snapshot(reopened, keepClaims));
      expect(claimed.message).toMatch(/Another thread has a claim/);
      expect(yield* devices.agentClaims(otherThread)).toEqual([]);
    }).pipe(
      Effect.provideService(DeviceService.DeviceService, devices),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Unexpected spawn"),
      }),
    );
  }).pipe(Effect.provide(fixtureServices)),
);
