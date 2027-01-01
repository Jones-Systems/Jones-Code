import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DeviceId, type SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceService from "./DeviceService.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";

const GATEWAY = "https://simlock.test:4700";

const config = (overrides: Partial<SimlockDeviceHostConfig> = {}): SimlockDeviceHostConfig => ({
  kind: "simlock",
  id: "pool",
  label: "Device pool",
  gatewayUrl: `${GATEWAY}/`,
  agentToken: "agent-token",
  maxLeases: 2,
  maxLeaseMinutes: 60,
  ...overrides,
});

const CATALOG = {
  platforms: [
    {
      platform: "ios",
      modelRuntimes: { "iPhone 17 Pro": ["27.0"], "Apple TV 4K": ["27.0"], "iPhone 12": [] },
      modelClasses: { "iPhone 17 Pro": "phone", "Apple TV 4K": "tv", "iPhone 12": "phone" },
    },
    {
      platform: "android",
      modelRuntimes: { "Pixel 9": ["36"], "Pixel 8": ["36"] },
      modelWorkers: { "Pixel 9": ["worker-a"], "Pixel 8": [] },
    },
  ],
};

/** The gateway's HTTP API and T3's agent-device CLI, recording what was asked of them. */
const fakePool = (
  options: {
    /** What the agent-device CLI prints before exiting 1 from `open`. */
    readonly failOpen?: unknown;
    /** What `GET /v1/status` answers; no enrolled phones by default. */
    readonly status?: unknown;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const requests: Array<string> = [];
    const commands: Array<{ readonly args: ReadonlyArray<string>; readonly cwd?: string }> = [];
    let leases = 0;
    let renewStatus = 200;
    let statusCode = 200;
    let catalogStatus = 200;
    let holdClose: Effect.Effect<void> = Effect.void;
    let failClose = false;
    let deleteStatus = 202;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}`);
        const json = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        if (request.headers.authorization !== "Bearer agent-token")
          return json({ error: { code: "UNAUTHENTICATED", message: "Unknown bearer token" } }, 401);
        if (url.pathname === "/v1/catalog") return json(CATALOG, catalogStatus);
        if (url.pathname === "/v1/status") return json(options.status ?? {}, statusCode);
        if (url.pathname.endsWith("/renew")) return json({}, renewStatus);
        if (request.method === "DELETE")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: deleteStatus }));
        return json({}, 404);
      }),
    );
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          const args = input.args.slice(1);
          commands.push({ args, ...(input.cwd ? { cwd: input.cwd } : {}) });
          const command = args[0];
          const session = args[args.indexOf("--session") + 1]!;
          const configFile = args[args.indexOf("--config") + 1]!;
          const stateDir = (
            JSON.parse(yield* fs.readFileString(configFile)) as { stateDir: string }
          ).stateDir;
          if ((yield* HostProcess.Platform) !== "win32") {
            let parent = stateDir;
            for (let i = 0; i < 4; i++) {
              expect((yield* fs.stat(parent)).mode & 0o777).toBe(0o700);
              parent = path.dirname(parent);
            }
          }
          if (command === "close") yield* holdClose;
          const failure =
            command === "open"
              ? options.failOpen
              : command === "close" && failClose
                ? { error: { message: "Could not close the agent session." } }
                : undefined;
          if (failure) {
            return {
              stdout: JSON.stringify(failure),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(1),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }
          if (command === "open") {
            const dir = path.join(stateDir, "remote-connections");
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, `${session}.json`),
              JSON.stringify({ leaseId: `lease-${++leases}` }),
            );
          }
          if (command === "screenshot") yield* fs.writeFile(args[1]!, new Uint8Array([1, 2, 3]));
          return {
            stdout: "{}",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }).pipe(Effect.orDie),
    });
    const ran = (command: string) => commands.filter(({ args }) => args[0] === command);
    return {
      http,
      runner,
      requests,
      ran,
      endLeases: () => {
        renewStatus = 404;
      },
      setStatusCode: (next: number) => {
        statusCode = next;
      },
      /** The fake CLI reads real files, so a release can outlast the clock step that started it. */
      untilDeletes: (count: number) =>
        Effect.promise(() =>
          expect
            .poll(() => requests.filter((entry) => entry.startsWith("DELETE ")).length)
            .toBe(count),
        ),
      setCatalogStatus: (next: number) => {
        catalogStatus = next;
      },
      holdClose: (until: Effect.Effect<void>) => {
        holdClose = until;
      },
      setReleaseResponses: (agentCloseFails: boolean, httpStatus: number) => {
        failClose = agentCloseFails;
        deleteStatus = httpStatus;
      },
    };
  });

const makeSecretResolver = (values: Record<string, string> = {}) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    read: (references) =>
      Effect.succeed(references.map((reference) => values[reference.reference])),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  });

const layerWith = (secrets: Layer.Layer<SecretResolver.SecretResolver>) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-simlock-host-" }),
    secrets,
  ).pipe(Layer.provideMerge(NodeServices.layer));

const layer = layerWith(makeSecretResolver());

const tokenSource = { provider: SecretProviderId.make("homelab"), reference: "simlock#token" };

const makeHost = (
  pool: Effect.Success<ReturnType<typeof fakePool>>,
  hostConfig: SimlockDeviceHostConfig,
  scope: Scope.Scope,
  savedConfig: Effect.Effect<SimlockDeviceHostConfig | undefined> = Effect.succeed(hostConfig),
  onLeaseEnded: (leaseId: string) => Effect.Effect<void> = () => Effect.void,
) =>
  SimlockDeviceHost.make(
    hostConfig,
    Effect.succeed({ nodePath: "node", entryPath: "/tools/agent-device.mjs" }),
    savedConfig,
    onLeaseEnded,
  ).pipe(
    Effect.provideService(HttpClient.HttpClient, pool.http),
    Effect.provideService(ProcessRunner.ProcessRunner, pool.runner),
    Effect.provideService(Scope.Scope, scope),
  );

describe("Simlock device host", () => {
  it.effect("leases a pool device for agents and serves its screen and input to the panel", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* ServerConfig.ServerConfig;
      const legacy = path.join(server.stateDir, "device", "simlock", "pool");
      yield* fs.makeDirectory(legacy, { recursive: true });
      if ((yield* HostProcess.Platform) !== "win32") yield* fs.chmod(legacy, 0o775);
      const workspace = yield* fs.makeTempDirectoryScoped();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);

      const catalog = (yield* ready.devices.list).devices;
      // Only models a worker can make right now, and only phones and tablets.
      expect(catalog.map((device) => [device.id, device.version])).toEqual([
        ["simlock:ios:iPhone 17 Pro", "iOS 27.0"],
        ["simlock:android:Pixel 9", "Android 36"],
      ]);

      const leaseId = yield* ready.devices.boot(catalog[1]!, { workspaceRoot: workspace });
      expect(leaseId).toBe("lease-1");
      const [open] = pool.ran("open");
      expect(open?.args.slice(0, 5)).toEqual([
        "open",
        "--platform",
        "android",
        "--device",
        "Pixel 9",
      ]);
      expect(open?.cwd).toBe(yield* fs.realPath(workspace));
      expect(pool.ran("connect")[0]?.args).toContain(`${GATEWAY}/v1/agent-device`);

      const binding = yield* ready.devices.agentEndpoint!(leaseId);
      expect(binding).toMatchObject({
        baseUrl: `${GATEWAY}/v1/agent-device`,
        token: "agent-token",
        agentDeviceId: null,
        session: open?.args[open.args.indexOf("--session") + 1],
        installDirectory: yield* fs.realPath(workspace),
      });
      expect((yield* ready.devices.list).devices.at(-1)).toMatchObject({
        id: "lease-1",
        name: "Pixel 9",
        booted: true,
      });

      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/lease-1/stream.avcc",
          new URLSearchParams(),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/stream`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-1" }),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/input`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/helper/lease-1/config", new URLSearchParams()),
      ).toBeNull();
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-2" }),
        ),
      ).toBeNull();
      expect([...(yield* ready.devices.screenshot({ ...catalog[1]!, id: leaseId }))]).toEqual([
        1, 2, 3,
      ]);
      expect(pool.ran("screenshot")[0]?.args[2]).toBe("--session");

      yield* ready.devices.shutdown({ id: leaseId, platform: "android" });
      expect(pool.ran("close")).toHaveLength(1);
      expect((yield* ready.devices.list).devices.some((device) => device.booted)).toBe(false);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("requests native XCTest pixels for iOS simulator screenshots", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Effect.scope;
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const simulator = (yield* ready.devices.list).devices.find(
        (device) => device.platform === "ios",
      )!;
      const id = yield* ready.devices.boot(simulator);

      yield* ready.devices.screenshot({ ...simulator, id });
      expect(pool.ran("screenshot")[0]?.args.slice(2, 7)).toEqual([
        "--capture-backend",
        "runner",
        "--scale",
        "1",
        "--session",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("offers enrolled phones on usable workers and leases one as a physical device", () =>
    Effect.gen(function* () {
      const phone = (model: string, overrides: Record<string, unknown> = {}) => ({
        spec: { platform: "ios", model, osVersion: "26.1" },
        state: "ready",
        physical: true,
        class: "phone",
        workerId: "worker-a",
        ...overrides,
      });
      const pool = yield* fakePool({
        status: {
          workers: [
            { id: "worker-a", connection: "connected", drained: false },
            { id: "worker-b", connection: "connected", drained: true },
          ],
          devices: [
            phone("iPhone 15", {
              spec: { platform: "ios", model: "iPhone 15", osVersion: "18.6:beta" },
            }),
            phone("iPhone 13", { state: "absent" }),
            phone("iPhone 14", { workerId: "worker-b" }),
            phone("Apple Watch", { class: "watch" }),
          ],
        },
      });
      pool.setStatusCode(503);
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const names = (devices: ReadonlyArray<{ readonly name: string; readonly version: string }>) =>
        devices.map((device) => `${device.name} ${device.version}`);

      // A gateway that cannot list phones still offers its simulators, and the next listing retries.
      expect(names((yield* ready.devices.list).devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
      ]);
      pool.setStatusCode(200);
      const devices = (yield* ready.devices.list).devices;
      expect(names(devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
        "iPhone 15 iOS 18.6:beta",
      ]);

      const physical = devices.find((device) => device.physical)!;
      const id = yield* ready.devices.boot(physical);
      expect(pool.ran("open")[0]?.args.slice(0, 8)).toEqual([
        "open",
        "--platform",
        "ios",
        "--device",
        "iPhone 15",
        "--physical",
        "--os",
        "18.6:beta",
      ]);
      expect((yield* ready.devices.list).devices.find((device) => device.booted)).toMatchObject({
        name: "iPhone 15",
        physical: true,
      });
      yield* ready.devices.screenshot({ ...physical, id });
      expect(pool.ran("screenshot")[0]?.args[2]).toBe("--session");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("caps leases at the limit", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ maxLeases: 1 }), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!);

      const refused = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(refused.message).toContain("limited to 1 device");
      expect(pool.ran("open")).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("sends saved and machine tokens only to the gateway each belongs to", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const availability = (baseUrl: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const host = yield* makeHost(pool, config({ agentToken: "" }), scope).pipe(
            Effect.provideService(HostProcess.Environment, {
              AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
              AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
            }),
          );
          const result = yield* host.platformAvailability("ios");
          yield* Scope.close(scope, Exit.void);
          return result;
        });

      expect(
        yield* SimlockDeviceHost.resolveSimlockToken(
          yield* SecretResolver.SecretResolver,
          "https://elsewhere.example:4700",
          config({ agentToken: "saved-token" }),
          {},
        ),
      ).toBeNull();

      expect(yield* availability(`${GATEWAY}/v1/agent-device`)).toEqual({
        platform: "ios",
        available: true,
      });
      const requests = pool.requests.length;
      expect(yield* availability("https://elsewhere.example:4700/v1/agent-device")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toHaveLength(requests);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("does not send a token saved for a gateway that replaced its own", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(
        pool,
        config({ agentToken: tokenSource }),
        scope,
        Effect.succeed(
          config({ gatewayUrl: "https://elsewhere.example:4700", agentToken: tokenSource }),
        ),
      );
      expect(yield* host.platformAvailability("ios")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerWith(makeSecretResolver({ "simlock#token": "agent-token" }))),
    ),
  );

  it.effect("fails instead of using this machine's token when its secret cannot be read", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ agentToken: tokenSource }), scope).pipe(
        Effect.provideService(HostProcess.Environment, {
          AGENT_DEVICE_DAEMON_BASE_URL: `${GATEWAY}/v1/agent-device`,
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
        }),
      );
      const availability = yield* host.platformAvailability("ios");
      expect(availability.available).toBe(false);
      expect(availability.reason).toContain('secret provider "homelab"');
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("closes the session of a failed open so no lease is left behind", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        failOpen: { error: { message: "No device matches.", hint: "Retry." } },
      });
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const failure = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(String(failure.cause)).toContain("No device matches. Retry.");
      expect(pool.ran("close")).toHaveLength(1);
      // The failed open freed its slot.
      const retry = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(String(retry.cause)).toContain("No device matches. Retry.");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a watched lease renewed and stops listing it once Simlock ends it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const leaseId = yield* ready.devices.boot(iphone!);

      yield* TestClock.adjust("2 minutes");
      expect(pool.requests).toContain(`POST /v1/leases/${leaseId}/renew`);
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        true,
      );

      pool.endLeases();
      yield* TestClock.adjust("2 minutes");
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        false,
      );
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("holds a lease for its full maximum age, then returns it and reports it ended", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const ended = yield* Deferred.make<void>();
      const host = yield* makeHost(
        pool,
        config({ maxLeaseMinutes: 5 }),
        yield* Scope.make(),
        undefined,
        () => Deferred.succeed(ended, undefined),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!);

      yield* TestClock.adjust("299 seconds");
      expect(pool.ran("close")).toHaveLength(0);
      expect(yield* Deferred.isDone(ended)).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(pool.ran("close")).toHaveLength(1);
      yield* Deferred.await(ended);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each([
    { entry: "close", retryStatus: 204 },
    { entry: "shutdown", retryStatus: 404 },
    { entry: "close", retryStatus: 410 },
  ] as const)(
    "keeps an unconfirmed lease on $entry and retires its sessions after HTTP $retryStatus",
    ({ entry, retryStatus }) =>
      Effect.gen(function* () {
        const pool = yield* fakePool();
        const scope = yield* Scope.fork(yield* Scope.Scope);
        const host = yield* makeHost(pool, config({ maxLeases: 1 }), scope);
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
        const target = {
          threadId: ThreadId.make("lease-owner"),
          hostId: host.id,
          deviceId: DeviceId.make("simlock:ios:iPhone 17 Pro"),
          platform: "ios" as const,
        };
        const owner = yield* service.open(target);
        const viewer = yield* service.open({
          ...target,
          threadId: ThreadId.make("lease-viewer"),
          deviceId: owner.deviceId,
        });
        const shutdown = () =>
          entry === "close"
            ? service.close({ ...target, deviceId: owner.deviceId, shutdown: true })
            : service.shutdown({ ...target, deviceId: owner.deviceId });
        pool.setReleaseResponses(true, 503);
        expect(yield* Effect.flip(shutdown())).toMatchObject({
          _tag: "DeviceOperationError",
          operation: "shutdown",
        });
        const held = yield* service.list;
        expect(held.sessions).toEqual([owner, viewer]);
        expect(held.devices.find(({ id }) => id === owner.deviceId)?.booted).toBe(true);
        expect(yield* Effect.flip(service.open(target))).toMatchObject({
          reason: expect.stringContaining("limited to 1 device"),
        });
        expect(
          yield* Effect.flip(service.open({ ...target, deviceId: owner.deviceId })),
        ).toMatchObject({ _tag: "DeviceOperationError", operation: "open" });
        expect((yield* service.state).sessions).toEqual([owner, viewer]);
        yield* TestClock.adjust("2 minutes");
        yield* pool.untilDeletes(2);
        expect(pool.requests).not.toContain(`POST /v1/leases/${owner.deviceId}/renew`);

        pool.setReleaseResponses(true, retryStatus);
        yield* shutdown();
        // The first attempt, one background retry, and this one.
        expect(pool.ran("close")).toHaveLength(3);
        expect(pool.requests.filter((method) => method.startsWith("DELETE "))).toEqual(
          Array.from({ length: 3 }, () => `DELETE /v1/leases/${owner.deviceId}`),
        );
        expect((yield* service.state).sessions).toEqual([]);
        expect((yield* service.state).devices.some(({ id }) => id === owner.deviceId)).toBe(false);
        expect((yield* service.open(target)).deviceId).toBe("lease-2");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            layer,
            NodeCrypto.layer,
            ServerSettings.layerTest({ enableDeviceSupport: true }),
          ),
        ),
      ),
  );

  it.effect.each(["shutdown", "stop", "maximum age"] as const)(
    "retries a release left unconfirmed by $0 without renewing the lease",
    (cause) =>
      Effect.gen(function* () {
        const pool = yield* fakePool();
        const ended = yield* Deferred.make<void>();
        const scope = yield* Scope.make();
        const host = yield* makeHost(pool, config({ maxLeaseMinutes: 5 }), scope, undefined, () =>
          Deferred.succeed(ended, undefined),
        );
        const ready = yield* host.ensureReady(() => Effect.void);
        const [iphone] = (yield* ready.devices.list).devices;
        const id = yield* ready.devices.boot(iphone!);
        const held = ready.devices.list.pipe(
          Effect.map(({ devices }) => devices.some((device) => device.id === id)),
        );
        pool.setReleaseResponses(true, 503);
        if (cause === "shutdown")
          yield* Effect.flip(ready.devices.shutdown({ id, platform: "ios" }));
        else if (cause === "stop") yield* host.stop;
        else yield* TestClock.adjust("5 minutes");
        yield* pool.untilDeletes(1);
        expect(yield* held).toBe(true);
        const renewals = () => pool.requests.filter((entry) => entry.endsWith("/renew")).length;
        const before = renewals();

        yield* TestClock.adjust("2 minutes");
        yield* pool.untilDeletes(2);
        expect(yield* held).toBe(true);
        expect(yield* Deferred.isDone(ended)).toBe(false);
        pool.setReleaseResponses(true, 404);
        yield* TestClock.adjust("2 minutes");
        yield* Deferred.await(ended);
        expect(yield* held).toBe(false);
        expect(renewals()).toBe(before);
        const closes = pool.ran("close").length;
        yield* Scope.close(scope, Exit.void);
        expect(pool.ran("close")).toHaveLength(closes);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  const serviceLayer = Layer.mergeAll(
    layer,
    NodeCrypto.layer,
    ServerSettings.layerTest({ enableDeviceSupport: true }),
  );
  /** A pool host in a device service, wired the way the running server wires them. */
  const makeService = Effect.fn("makeService")(function* (
    pool: Effect.Success<ReturnType<typeof fakePool>>,
    hostConfig: SimlockDeviceHostConfig,
    launchers?: DeviceService.AgentDeviceLaunchers,
  ) {
    let ended: (leaseId: string) => Effect.Effect<void> = () => Effect.void;
    const host = yield* makeHost(pool, hostConfig, yield* Scope.Scope, undefined, (leaseId) =>
      ended(leaseId),
    );
    const service = yield* DeviceService.makeWithHosts(
      new Map([[host.id, host]]),
      undefined,
      undefined,
      undefined,
      launchers,
    );
    ended = (leaseId) => service.leaseEnded(host.id, leaseId);
    const target = {
      threadId: ThreadId.make("lease-owner"),
      hostId: host.id,
      deviceId: DeviceId.make("simlock:ios:iPhone 17 Pro"),
      platform: "ios" as const,
    };
    return { host, service, target };
  });

  it.effect("frees a lease whose token was revoked once it must have expired", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const { service, target } = yield* makeService(pool, config({ maxLeases: 1 }));
      const { deviceId } = yield* service.open(target);
      const updates = yield* service.subscribe;
      pool.setReleaseResponses(true, 401);
      pool.setCatalogStatus(401);
      yield* Effect.flip(service.close({ ...target, deviceId, shutdown: true }));
      yield* TestClock.adjust("2 minutes");
      yield* pool.untilDeletes(2);
      expect((yield* service.state).sessions).toHaveLength(1);

      yield* TestClock.adjust("1 hour");
      const [retired] = yield* Stream.fromSubscription(updates).pipe(
        Stream.filter(({ sessions }) => sessions.length === 0),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(retired?.devices.some(({ id }) => id === deviceId)).toBe(false);
      pool.setCatalogStatus(200);
      expect((yield* service.open(target)).deviceId).toBe("lease-2");
    }).pipe(Effect.scoped, Effect.provide(serviceLayer)),
  );

  const makeLaunchers = (bind: Effect.Effect<void>): DeviceService.AgentDeviceLaunchers => ({
    prepare: Effect.void,
    bind: ({ session }) => bind.pipe(Effect.as(session)),
    prune: () => Effect.void,
    release: () => Effect.void,
  });

  it.effect("shuts down a lease that ends while the shutdown waits for a launcher", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const binding = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const { host, service, target } = yield* makeService(
        pool,
        config({ maxLeaseMinutes: 5 }),
        makeLaunchers(
          Deferred.succeed(binding, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
        ),
      );
      const { deviceId } = yield* service.open(target);
      const updates = yield* service.subscribe;
      const bound = yield* service
        .agentLauncher({ ...target, deviceId, targetArgs: [] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(binding);
      const stopping = yield* service.shutdown({ ...target, deviceId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 minutes");
      // The ended lease's sessions are retired, and pruning their launchers now waits for the bind.
      yield* Stream.fromSubscription(updates).pipe(
        Stream.filter(({ sessions }) => sessions.length === 0),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(bound);
      yield* Fiber.join(stopping);
      yield* service.readiness(host.id);
      expect(pool.ran("close")).toHaveLength(1);
      expect((yield* service.state).sessions).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(serviceLayer)),
  );

  it.effect("binds another device's launcher while a lease is slow to end", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const closing = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const { service, target } = yield* makeService(pool, config(), makeLaunchers(Effect.void));
      const ending = yield* service.open(target);
      const other = yield* service.open(target);
      pool.holdClose(
        Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      );
      const stopping = yield* service
        .shutdown({ ...target, deviceId: ending.deviceId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(closing);
      const launcher = yield* service.agentLauncher({
        ...target,
        deviceId: other.deviceId,
        targetArgs: [],
      });
      expect(Option.isSome(launcher)).toBe(true);
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(stopping);
      expect((yield* service.state).sessions).toEqual([other]);
    }).pipe(Effect.scoped, Effect.provide(serviceLayer)),
  );

  it.effect("finds a lease by the pool model it was opened as, unless two leases share it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const threadId = ThreadId.make("thread");
      const deviceId = DeviceId.make("simlock:ios:iPhone 17 Pro");
      const open = { threadId, hostId: "pool", deviceId, platform: "ios" } as const;
      expect((yield* service.open(open)).deviceId).toBe("lease-1");
      expect((yield* service.open(open)).deviceId).toBe("lease-2");

      expect(Option.isNone(yield* service.locateSession({ threadId, deviceId }))).toBe(true);
      const ambiguous = yield* service
        .close({ threadId, deviceId, shutdown: true })
        .pipe(Effect.flip);
      expect(ambiguous.message).toContain("no shutdown was attempted");
      expect((yield* service.state).sessions).toHaveLength(2);

      yield* service.close({ threadId, deviceId: DeviceId.make("lease-2"), shutdown: true });
      yield* service.open({ ...open, deviceId: DeviceId.make("lease-1") });
      const located = yield* service.locateSession({ threadId, deviceId });
      expect(Option.getOrUndefined(located)?.deviceId).toBe("lease-1");
      yield* service.close({ threadId, deviceId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
      expect(pool.ran("close")).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodeCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );
});
