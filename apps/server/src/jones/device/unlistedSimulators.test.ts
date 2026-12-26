// oxlint-disable effecttsgo/node-builtin-import -- A fake build-gate and xcrun run as real processes, because the queue is about processes.
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { DeviceError, DeviceToolError, LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts/device";
import { DeviceBootWaitingError } from "@t3tools/contracts/jones/deviceBootWaiting";
import * as Net from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import type { DeviceHostReady, HostDevice } from "../../device/DeviceHost.ts";
import { makeDeviceHubOperations } from "../../device/DeviceHubOperations.ts";
import * as SshDeviceHost from "../../device/SshDeviceHost.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { DeviceDirectGrants } from "./DeviceDirectGrants.ts";
import { bootWaitingForClient, simulatorBootQueueScript } from "./simulatorBootQueue.ts";

const LISTED = "00000000-0000-4000-8000-000000000001";
const NEVER_BOOTED = "00000000-0000-4000-8000-000000000002";
const hubSimulator = {
  id: LISTED,
  name: "iPhone 17",
  version: "iOS 26.4",
  platform: "ios",
  booted: true,
  physical: false,
};
const simulator = (udid: string, name: string, overrides: object = {}) => ({
  udid,
  name,
  state: "Shutdown",
  isAvailable: true,
  ...overrides,
});
const simctlOutput = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [
      simulator(LISTED, "iPhone 17", { state: "Booted" }),
      simulator(NEVER_BOOTED, "iPhone 17 Pro"),
      simulator("removed-runtime", "iPhone Duo", { isAvailable: false }),
    ],
    "com.apple.CoreSimulator.SimRuntime.watchOS-26-4": [simulator("watch", "Apple Watch")],
  },
});

const fixture = (
  options: {
    readonly result?: { readonly code: number; readonly stdout: string };
    readonly iosAvailable?: boolean;
    readonly hub?: object;
  } = {},
) => {
  const scripts: Array<{ script: string | undefined; timeoutMs: number | undefined }> = [];
  const requests: Array<{ path: string; body: unknown }> = [];
  const run: DeviceHostReady["run"] = (command, args, runOptions) =>
    Effect.sync(() => {
      expect(command).toBe("sh");
      scripts.push({ script: args[1], timeoutMs: runOptions?.timeoutMs });
      return { stderr: "", ...(options.result ?? { code: 0, stdout: simctlOutput }) };
    });
  const operations = makeDeviceHubOperations({
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http: HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        if (path === "/api/devices") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(options.hub ?? { simulators: [hubSimulator], emulators: [] }),
          );
        }
        requests.push({
          path,
          body:
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined,
        });
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }),
    ),
    run,
    platformAvailable: (platform) =>
      Effect.succeed(platform === "ios" && (options.iosAvailable ?? true)),
  });
  return { operations, scripts, requests };
};

describe("simulators the hub leaves out", () => {
  it.effect("lists a never-booted simulator once and boots it by its UDID", () =>
    Effect.gen(function* () {
      const { operations, scripts, requests } = fixture();
      const listed = yield* operations.list;
      const added = {
        id: NEVER_BOOTED,
        name: "iPhone 17 Pro",
        version: "iOS 26.4",
        platform: "ios" as const,
        booted: false,
        physical: false,
      };
      expect(listed.devices).toEqual([hubSimulator, added]);
      expect(listed.detail).toBeUndefined();
      expect(scripts).toHaveLength(1);
      // The setup check must gate simctl, which can start Xcode's installer.
      expect(scripts[0]?.script).toMatch(/^xcodebuild -checkFirstLaunchStatus .*\|\| exit 1\n/);
      expect(scripts[0]?.timeoutMs).toBe(10_000);

      expect(yield* operations.boot(added)).toBe(NEVER_BOOTED);
      expect(requests).toEqual([
        {
          path: "/api/devices/boot",
          body: { platform: "ios", id: NEVER_BOOTED, name: "iPhone 17 Pro" },
        },
        { path: "/vendor/serve-sim/grid/api/start", body: { udid: NEVER_BOOTED } },
      ]);
    }),
  );

  it.effect.each([
    { failure: "times out", result: { code: 124, stdout: "" } },
    { failure: "returns invalid JSON", result: { code: 0, stdout: "{" } },
  ])("keeps the hub's list and says what is missing when simctl $failure", ({ result }) =>
    Effect.gen(function* () {
      const listed = yield* fixture({ result }).operations.list;
      expect(listed.devices).toEqual([hubSimulator]);
      expect(listed.detail).toContain("never been booted");
      // Marking iOS incomplete would discard the hub's simulators.
      expect(listed.incompletePlatforms).toBeUndefined();
    }),
  );

  it.effect("does not run simctl without iOS support or after the hub's own simctl failed", () =>
    Effect.gen(function* () {
      const unavailable = fixture({ iosAvailable: false });
      yield* unavailable.operations.list;
      expect(unavailable.scripts).toEqual([]);
      const failed = fixture({
        hub: {
          simulators: [],
          emulators: [],
          errors: [{ message: "[apple-utils] Failed to run `xcrun simctl list devices --json`:" }],
        },
      });
      expect((yield* failed.operations.list).incompletePlatforms).toEqual(["ios"]);
      expect(failed.scripts).toEqual([]);
    }),
  );
});

const PHONE = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const phone: HostDevice = {
  id: PHONE,
  name: "iPhone 17",
  version: "iOS 27.0",
  platform: "ios",
  booted: false,
  physical: false,
};

const SHARED = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const at = (name) => path.join(__dirname, name);
const has = (name) => fs.existsSync(at(name));
const load = (name) => { try { return JSON.parse(fs.readFileSync(at(name), "utf8")); } catch { return null; } };
const save = (name, value) => { fs.writeFileSync(at(name + process.pid), JSON.stringify(value)); fs.renameSync(at(name + process.pid), at(name)); };
const log = (line) => fs.appendFileSync(at("events"), line + "\\n");
`;
/** A synthetic build-gate with the same ticket and queue lock used for admission. */
const FAKE_GATE = String.raw`#!/usr/bin/python3
import fcntl, json, os, signal, subprocess, sys, time
from contextlib import contextmanager
from pathlib import Path

bin = Path(__file__).parent
queue = Path(os.environ["HOME"]) / ".local/state/host-tooling/build-gate"
tickets = queue / "tickets"
running = queue / "running"
action, *args = sys.argv[1:]

@contextmanager
def locked():
    with (queue / "queue.lock").open("r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield

def log(event):
    with (bin / "events").open("a") as out:
        out.write(event + "\n")

def waiting():
    return [path for path in sorted(tickets.glob("*.json")) if json.loads(path.read_bytes())["state"] == "waiting"]

if action == "mode":
    print("off" if (bin / "off").exists() else "enforce")
    sys.exit(0)
if (bin / "unusable").exists():
    print("build-gate: not started: no role is configured", file=sys.stderr)
    sys.exit(78)

ticket = tickets / (str(time.time_ns()) + ".json")
label = args[args.index("--label") + 1]
began = time.monotonic()
deadline = began + float(args[args.index("--wait-timeout") + 1])
admitted = False
event = "stopped"

def stop(*_):
    raise SystemExit(143)

signal.signal(signal.SIGTERM, stop)
try:
    with locked():
        ticket.write_text(json.dumps({"label": label, "kind": "simulator", "state": "waiting"}))
        ticket.chmod(0o600)
        log("queued")
    while True:
        with locked():
            record = json.loads(ticket.read_bytes())
            if record["state"] == "cancelled":
                event = "withdrawn"
                print("build-gate: not started: cancelled", file=sys.stderr)
                sys.exit(75)
            if time.monotonic() >= deadline:
                event = "gave up"
                print("build-gate: not started: no room within a moment: demand is 210%, at or above 180%", file=sys.stderr)
                sys.exit(75)
            if (bin / "room").exists() and waiting()[0] == ticket and not running.exists():
                record["state"] = "running"
                ticket.write_text(json.dumps(record))
                running.touch()
                admitted = True
                break
        time.sleep(0.05)
    if (bin / "hold-boot").exists():
        log("admitted")
        while not (bin / "resume-boot").exists():
            time.sleep(0.05)
    subprocess.run(["xcrun", "simctl", "bootstatus", args[-1], "-b"], check=True)
    while not (bin / "settled").exists():
        time.sleep(0.05)
    event = "released"
finally:
    with locked():
        ticket.unlink(missing_ok=True)
        if admitted:
            running.unlink()
        log(event)
`;
// Run the real withdrawal code against the fixture's home instead of the test host's queue.
const FIXTURE_PYTHON = `#!/usr/bin/python3
import os, pwd, sys
from types import SimpleNamespace
pwd.getpwuid = lambda uid: SimpleNamespace(pw_dir=os.environ["HOME"])
source, *args = sys.argv[sys.argv.index("-c") + 1:]
sys.argv = ["-c", *args]
exec(source)
`;
const FAKE_XCRUN = `${SHARED}
const [, action, udid] = process.argv.slice(2);
const set = (state) => save("simulators", load("simulators").map((entry) => entry.udid === udid ? { ...entry, state } : entry));
if (action === "list") {
  let listed = load("simulators");
  if (has("external-boot-listing-gap") && fs.readFileSync(at("events"), "utf8").includes("withdrawn")) {
    const failed = load("failed-listings") ?? 0;
    if (failed < 2) {
      save("failed-listings", failed + 1);
      log("listing unavailable");
      process.exit(1);
    }
    listed = listed.map((entry) => entry.state === "Booting" ? { ...entry, state: "Booted" } : entry);
  }
  console.log(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": listed } }));
}
else if (load("simulators").find((entry) => entry.udid === udid).state === "Shutdown") {
  log("boot"); set("Booting");
  if (!has("stuck")) setTimeout(() => { set("Booted"); log("booted"); }, 300);
}
`;

const makeMac = Effect.fn("makeMac")(function* (options: { readonly gate?: boolean } = {}) {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-boot-queue-"))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  // Where the installer puts it. A server started from the Dock has no such PATH entry.
  const bin = NodePath.join(home, ".local", "bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const queue = NodePath.join(home, ".local", "state", "host-tooling", "build-gate");
  NodeFS.mkdirSync(NodePath.join(queue, "tickets"), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(queue, "queue.lock"), "", { mode: 0o600 });
  const tools = NodePath.join(home, "tools");
  NodeFS.mkdirSync(tools);
  if (options.gate !== false)
    NodeFS.writeFileSync(NodePath.join(bin, "build-gate"), FAKE_GATE, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(bin, "xcrun"), FAKE_XCRUN, { mode: 0o755 });
  NodeFS.symlinkSync(NodePath.join(bin, "xcrun"), NodePath.join(tools, "xcrun"));
  NodeFS.writeFileSync(NodePath.join(tools, "python3"), FIXTURE_PYTHON, { mode: 0o755 });
  const file = (name: string) => NodePath.join(bin, name);
  const mark = (name: string) => NodeFS.writeFileSync(file(name), "");
  const simulators = (state: string) =>
    NodeFS.writeFileSync(
      file("simulators"),
      JSON.stringify([
        { udid: PHONE, name: "iPhone 17", state },
        { udid: OTHER, name: "iPhone 16", state: "Booted" },
      ]),
    );
  simulators("Shutdown");
  const events = () =>
    NodeFS.existsSync(file("events"))
      ? NodeFS.readFileSync(file("events"), "utf8").trim().split("\n")
      : [];
  const until = (event: string) =>
    Effect.promise(() => expect.poll(events, { timeout: 15_000 }).toContain(event));
  return {
    home,
    tickets: NodePath.join(queue, "tickets"),
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
    mark,
    simulators,
    events,
    until,
    inLine: () => NodeFS.readdirSync(NodePath.join(queue, "tickets")).length,
  };
});
type Mac = Effect.Success<ReturnType<typeof makeMac>>;

/** Device operations on `mac` as LocalDeviceHost builds them, with shorter waits. */
const makeOperations = Effect.fn("makeOperations")(function* (
  mac: Mac,
  options: {
    readonly waitSeconds?: number;
    readonly bootedByMs?: number;
    readonly env?: Record<string, string>;
  } = {},
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const requests: string[] = [];
  const commands: string[] = [];
  const run: DeviceHostReady["run"] = (command, args, runOptions) => {
    commands.push(command);
    const [flag, script, udid, wait, bootedBy] = args;
    return runner
      .run({
        command,
        args: [
          flag!,
          script!,
          udid!,
          String(options.waitSeconds ?? wait),
          String(options.bootedByMs ?? bootedBy),
        ],
        env: { ...mac.env, ...options.env },
        timeout: runOptions?.timeoutMs ?? 20_000,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) => ({
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.timedOut ? 124 : Number(result.code ?? 127),
        })),
        Effect.orDie,
      );
  };
  const operations = makeDeviceHubOperations({
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http: HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(new URL(request.url).pathname);
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: PHONE }));
      }),
    ),
    run,
    nodePath: process.execPath,
    platformAvailable: () => Effect.succeed(true),
  });
  return { operations, requests, commands };
});

const isDeviceToolError = Schema.is(DeviceToolError);
const encodeDeviceError = Schema.encodeEffect(DeviceError);
const decodeDeviceError = Schema.decodeEffect(DeviceError);
const HUB_BOOT = "/api/devices/boot";
const ATTACH = "/vendor/serve-sim/grid/api/start";
const live = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  NodeCrypto.layer,
);

describe("starting an iOS simulator on a Mac with a build queue", () => {
  it.live("boots in turn, then attaches while the queue keeps the slot", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.mark("room");
      const { operations, requests } = yield* makeOperations(mac);
      expect(yield* operations.boot(phone)).toBe(PHONE);
      expect(mac.events()).toEqual(["queued", "boot", "booted"]);
      expect(requests).toEqual([ATTACH]);
      mac.mark("settled");
      yield* mac.until("released");
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("says that nothing was started when there is no room", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const { operations, requests } = yield* makeOperations(mac, { waitSeconds: 1 });
      const error = yield* operations.boot(phone).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DeviceBootWaitingError",
        started: false,
        reason: "no room within a moment: demand is 210%, at or above 180%",
        bootedSimulators: [{ id: OTHER, name: "iPhone 16" }],
      });
      expect(error.message).toContain(`iPhone 16 (${OTHER})`);
      expect(requests).toEqual([]);
      expect(mac.inLine()).toBe(0);
      expect(mac.events()).toEqual(["queued", "gave up"]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("takes a cancelled boot out of the queue", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const { operations } = yield* makeOperations(mac);
      const opening = yield* operations.boot(phone).pipe(Effect.forkChild);
      yield* mac.until("queued");
      yield* Fiber.interrupt(opening);
      yield* mac.until("withdrawn");
      expect(mac.events()).toEqual(["queued", "withdrawn"]);
      expect(mac.inLine()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("withdraws a queued boot past an earlier malformed ticket", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const { operations } = yield* makeOperations(mac);
      const malformed = NodePath.join(mac.tickets, "1.json");
      NodeFS.writeFileSync(malformed, "{", { mode: 0o600 });
      const opening = yield* operations.boot(phone).pipe(Effect.forkChild);
      yield* mac.until("queued");
      yield* Fiber.interrupt(opening);
      yield* mac.until("withdrawn");
      expect(NodeFS.readdirSync(mac.tickets)).toEqual(["1.json"]);
      expect(NodeFS.readFileSync(malformed, "utf8")).toBe("{");
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("withdraws only the disconnected caller's queued ticket", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const args = ["-e", simulatorBootQueueScript, PHONE, "45", "105000"];
      const child = NodeChildProcess.spawn(process.execPath, args, {
        env: mac.env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      yield* mac.until("queued");
      const { operations } = yield* makeOperations(mac);
      const other = yield* operations.boot(phone).pipe(Effect.forkChild);
      yield* Effect.promise(() => expect.poll(mac.inLine).toBe(2));
      child.stdout.destroy();
      yield* mac.until("withdrawn");
      expect(mac.inLine()).toBe(1);
      mac.mark("room");
      mac.mark("settled");
      expect(yield* Fiber.join(other)).toBe(PHONE);
      yield* mac.until("released");
      expect(mac.inLine()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("keeps the slot after disconnect between admission and the first boot observation", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.mark("hold-boot");
      mac.mark("room");
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", simulatorBootQueueScript, PHONE, "45", "105000"],
        { env: mac.env, stdio: ["ignore", "pipe", "ignore"] },
      );
      const disconnected = new Promise((resolve) => child.once("exit", resolve));
      try {
        yield* mac.until("admitted");
        child.stdout.destroy();
        yield* Effect.promise(() => disconnected);
        expect(mac.events()).toEqual(["queued", "admitted"]);
        mac.mark("resume-boot");
        mac.mark("settled");
        yield* mac.until("released");
        expect(mac.events()).toEqual(["queued", "admitted", "boot", "booted", "released"]);
      } finally {
        mac.mark("resume-boot");
        mac.mark("settled");
      }
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("boots once for two callers", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const first = yield* makeOperations(mac);
      const second = yield* makeOperations(mac);
      const both = yield* Effect.all(
        [first.operations.boot(phone), second.operations.boot(phone)],
        {
          concurrency: "unbounded",
        },
      ).pipe(Effect.forkChild);
      yield* mac.until("queued");
      mac.mark("room");
      expect(yield* Fiber.join(both)).toEqual([PHONE, PHONE]);
      mac.mark("settled");
      yield* mac.until("released");
      expect(mac.events().filter((event) => event === "boot")).toHaveLength(1);
      expect(mac.inLine()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("does not queue for a simulator that is already on", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.simulators("Booted");
      const { operations, requests } = yield* makeOperations(mac);
      expect(yield* operations.boot(phone)).toBe(PHONE);
      expect(mac.events()).toEqual([]);
      expect(requests).toEqual([ATTACH]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("follows another caller's boot through a listing gap after withdrawing its ticket", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const { operations, requests } = yield* makeOperations(mac, { bootedByMs: 12_000 });
      const opening = yield* operations.boot(phone).pipe(Effect.forkChild);
      yield* mac.until("queued");
      mac.mark("external-boot-listing-gap");
      mac.simulators("Booting");
      expect(yield* Fiber.join(opening)).toBe(PHONE);
      expect(mac.events()).toEqual([
        "queued",
        "withdrawn",
        "listing unavailable",
        "listing unavailable",
      ]);
      expect(requests).toEqual([ATTACH]);
      expect(mac.inLine()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("calls an unfinished start still starting and leaves it running", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.mark("room");
      mac.mark("stuck");
      const { operations, requests } = yield* makeOperations(mac, { bootedByMs: 3_000 });
      const error = yield* operations.boot(phone).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "DeviceBootError", reason: "timeout" });
      expect(error.message).toContain("still starting");
      expect(mac.events()).not.toContain("stopped");
      // Attaching boots a simulator that is not on yet, outside the queue.
      expect(requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("reports a queue that cannot be used instead of going around it", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.mark("unusable");
      const { operations, requests } = yield* makeOperations(mac);
      const error = yield* operations.boot(phone).pipe(Effect.flip);
      expect(error.message).toContain("no role is configured");
      expect(requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live.each([
    { name: "no build-gate", gate: false, off: false, env: {} },
    { name: "the gate off on the whole Mac", gate: true, off: true, env: {} },
    { name: "BUILD_GATE=off", gate: true, off: false, env: { BUILD_GATE: "off" } },
  ])("lets the hub boot as before with $name", ({ gate, off, env }) =>
    Effect.gen(function* () {
      const mac = yield* makeMac({ gate });
      if (off) mac.mark("off");
      const { operations, requests } = yield* makeOperations(mac, { env });
      expect(yield* operations.boot(phone)).toBe(PHONE);
      expect(mac.events()).toEqual([]);
      expect(requests).toEqual([HUB_BOOT, ATTACH]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("leaves Android and physical devices to the hub", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      const { operations, requests, commands } = yield* makeOperations(mac);
      yield* operations.boot({ ...phone, id: "Pixel", platform: "android", physical: true });
      yield* operations.boot({ ...phone, physical: true });
      expect(requests).toEqual([HUB_BOOT, HUB_BOOT, ATTACH]);
      expect(commands).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live("queues on the machine an SSH host names", () =>
    Effect.gen(function* () {
      const mac = yield* makeMac();
      mac.mark("room");
      const requests: string[] = [];
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const args = command.args.map(String);
          const remote = args.slice(args.indexOf("mac.example") + 1);
          if (remote.at(-1)!.includes("simctl")) {
            const directory = /\.t3\/device\/hosts\/\w+/.exec(remote.at(-1)!)![0];
            NodeFS.mkdirSync(NodePath.join(mac.home, directory), { recursive: true });
            // sshd hands the joined arguments to the login shell of the other machine.
            return yield* real.spawn(
              ChildProcess.make("sh", ["-c", remote.join(" ")], { env: mac.env, extendEnv: false }),
            );
          }
          const forward = args.indexOf("-L");
          if (forward !== -1) {
            yield* Effect.acquireRelease(
              Effect.promise(
                () =>
                  new Promise<NodeHttp.Server>((resolve) => {
                    const server = NodeHttp.createServer((request, response) => {
                      if (request.method === "POST") requests.push(request.url!);
                      response.setHeader("content-type", "application/json");
                      response.end(JSON.stringify({ ok: true }));
                    });
                    const port = Number(args[forward + 1]!.split(":")[1]);
                    server.listen(port, "127.0.0.1", () => resolve(server));
                  }),
              ),
              (server) =>
                Effect.sync(() => {
                  server.closeAllConnections();
                  server.close();
                }),
            );
          }
          const output =
            forward !== -1
              ? "t3-device-forwards-held\n"
              : JSON.stringify({
                  nodePath: process.execPath,
                  platforms: [{ platform: "ios", available: true }],
                  hubPort: 1234,
                  hubToken: "token",
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                });
          const code = ChildProcessSpawner.ExitCode(0);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: forward !== -1 ? Effect.never : Effect.succeed(code),
            exitStatus: forward !== -1 ? Effect.never : Effect.succeed({ _tag: "Exited", code }),
            isRunning: Effect.succeed(forward !== -1),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make({
        kind: "ssh",
        id: "mac",
        label: "Mac",
        target: "mac.example",
      }).pipe(
        Effect.provideService(DeviceDirectGrants, {
          issue: () => Effect.succeed(null),
          admit: () => Effect.succeed({ _tag: "Denied" }),
        }),
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(mac.home, mac.home),
            Net.layer,
            FetchHttpClient.layer,
          ),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      expect(yield* ready.devices.boot(phone)).toBe(PHONE);
      expect(mac.events()).toEqual(["queued", "boot", "booted"]);
      expect(requests).toEqual([ATTACH]);
      mac.mark("settled");
      yield* mac.until("released");
    }).pipe(Effect.scoped, Effect.provide(live)),
  );

  it.live(
    "does not advertise fixedIdPlatforms for ios or boot via attach outside the build queue",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeMac();
        const { operations, requests } = yield* makeOperations(mac, { waitSeconds: 1 });
        // With nodePath set, iOS simulators refresh live state instead of trusting stale booted: true.
        expect(operations.fixedIdPlatforms).toBeUndefined();

        // Even if attach() is called directly with stale booted: true while the simulator is actually
        // off and the build queue is busy, attach() must not call serve-sim's start outside the queue.
        const waiting = yield* operations.attach({ ...phone, booted: true }).pipe(Effect.flip);
        expect(waiting).toMatchObject({
          _tag: "DeviceBootWaitingError",
          deviceId: PHONE,
          started: false,
        });
        expect(requests).toEqual([]);

        // Once the simulator is genuinely booted, attach() prepares its stream without queueing.
        mac.simulators("Booted");
        yield* operations.attach({ ...phone, booted: true });
        expect(requests).toEqual([ATTACH]);
      }).pipe(Effect.scoped, Effect.provide(live)),
  );
});

describe("the outcome callers see", () => {
  const operationsWith = (result: { readonly stdout: string; readonly code: number }) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make(() => Effect.never),
      run: () => Effect.succeed({ stderr: "ssh: connection lost", ...result }),
      nodePath: "/node",
      platformAvailable: () => Effect.succeed(true),
    });

  it.effect("answers before an MCP client gives up when the stream is slow", () =>
    Effect.gen(function* () {
      const failed = yield* Deferred.make<unknown>();
      yield* operationsWith({ stdout: '\n\n{"outcome":"booted"}\n', code: 0 })
        .boot(phone)
        .pipe(
          Effect.flip,
          Effect.flatMap((error) => Deferred.succeed(failed, error)),
          Effect.forkChild,
        );
      yield* TestClock.adjust("151 seconds");
      expect(yield* Deferred.await(failed)).toMatchObject({
        _tag: "DeviceBootError",
        reason: "timeout",
      });
    }),
  );

  it.effect("does not boot around a queue it lost contact with", () =>
    Effect.gen(function* () {
      const error = yield* operationsWith({ stdout: "\n\n", code: 255 })
        .boot(phone)
        .pipe(Effect.flip);
      expect(error.message).toContain("Lost contact with the build queue");
      expect(error.message).toContain("ssh: connection lost");
    }),
  );

  it.effect("sends the waiting error only to clients that can decode it", () =>
    Effect.gen(function* () {
      const waiting = new DeviceBootWaitingError({
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId: PHONE,
        deviceName: "iPhone 17",
        started: false,
        reason: "demand is 210%",
        bootedSimulators: [],
      });
      const forClient = (input: { readonly acceptsBootWaiting?: boolean }) =>
        Effect.fail(waiting).pipe(bootWaitingForClient(input), Effect.flip);
      expect(yield* forClient({ acceptsBootWaiting: true })).toBe(waiting);
      expect(yield* forClient({})).toMatchObject({
        _tag: "DevicePlatformUnavailableError",
        reason: waiting.message,
      });
      // MCP shows a declared error's message; anything else becomes an internal error.
      expect(isDeviceToolError(waiting)).toBe(true);
      const encoded = yield* encodeDeviceError(waiting);
      expect((yield* decodeDeviceError(encoded)).message).toBe(waiting.message);
    }),
  );
});
