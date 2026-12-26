import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type DeviceError, DeviceHostId, DeviceOperationError } from "@t3tools/contracts/device";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Net from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import {
  layerTest as serverSettingsLayerTest,
  ServerSettingsService,
} from "../../serverSettings.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceHost from "../../device/DeviceHost.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as SshDeviceHost from "../../device/SshDeviceHost.ts";
import * as LocalSshDeviceHost from "../../device/localSshDeviceHost.ts";
import { DeviceDirectGrants } from "./DeviceDirectGrants.ts";

afterEach(() => vi.restoreAllMocks());

it.effect(
  "retires a host when only its direct target changes and supplies lazy registered readiness",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const changes = yield* PubSub.unbounded<ServerSettings>();
      const hostId = DeviceHostId.make("mini");
      let settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        deviceHosts: [
          {
            kind: "ssh",
            id: hostId,
            label: "Mini",
            target: "vps-mini",
            directSshTarget: "laptop-mini-a",
          },
        ],
      };
      const instances: Array<{
        retired: boolean;
        currentEndpoint: Effect.Effect<DeviceHost.DeviceDirectMediaEndpoint | null>;
      }> = [];
      let ensureCalls = 0;
      vi.spyOn(LocalSshDeviceHost, "remoteSshDeviceHosts").mockImplementation((hosts) =>
        Effect.succeed([...hosts]),
      );
      vi.spyOn(SshDeviceHost, "make").mockImplementation(
        (host, _onReady, _onStatus, currentEndpoint) =>
          Effect.gen(function* () {
            expect(currentEndpoint).toBeDefined();
            const captured = { retired: false, currentEndpoint: currentEndpoint! };
            instances.push(captured);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                captured.retired = true;
              }),
            );
            const ready = {
              nodePath: "/node",
              hub: { origin: "http://hub.test" },
              directMedia: {
                target: host.directSshTarget!,
                owner: "owner",
                generation: String(instances.length),
                gatewayPort: 1234,
              },
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              run: () => Effect.die("Unexpected remote command"),
            };
            return {
              id: host.id,
              summary: Effect.succeed({
                id: host.id,
                label: host.label,
                kind: "ssh",
                hubInstalled: true,
                agentDeviceInstalled: false,
                platforms: [],
              }),
              current: Effect.succeed(ready),
              ensureReady: () => {
                ensureCalls++;
                return Effect.succeed(ready);
              },
            } as unknown as DeviceHost.DeviceHost["Service"];
          }),
      );
      const local = {
        id: DeviceHostId.make("local"),
        summary: Effect.succeed({
          id: DeviceHostId.make("local"),
          label: "Local",
          kind: "local",
          hubInstalled: false,
          agentDeviceInstalled: false,
          platforms: [],
        }),
        current: Effect.succeed(null),
      } as unknown as DeviceHost.DeviceHost["Service"];
      const service = yield* DeviceService.make.pipe(
        Effect.provideService(DeviceHost.DeviceHost, local),
        Effect.provideService(DeviceDirectGrants, {
          issue: () => Effect.succeed(null),
          admit: () => Effect.succeed({ _tag: "Denied" as const }),
        }),
        Effect.provideService(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Effect.provideService(ServerSettingsService, {
          getSettings: Effect.sync(() => settings),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        } as unknown as ServerSettingsService["Service"]),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Unexpected HTTP request")),
        ),
        Effect.provide(
          Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer, ProcessRunner.layer),
        ),
      );
      expect(instances).toHaveLength(1);
      expect((yield* instances[0]!.currentEndpoint)?.target).toBe("laptop-mini-a");
      const events = yield* service.subscribe;
      const nextHosts = Stream.fromSubscription(events).pipe(
        Stream.filter((state) => state.hosts.length === 2),
        Stream.take(1),
        Stream.runCollect,
      );
      settings = {
        ...settings,
        deviceHosts: [{ ...settings.deviceHosts[0]!, directSshTarget: "laptop-mini-b" }],
      };
      yield* PubSub.publish(changes, settings);
      yield* nextHosts;
      expect(instances).toHaveLength(2);
      expect(instances[0]!.retired).toBe(true);
      expect(instances[1]!.retired).toBe(false);
      expect((yield* instances[0]!.currentEndpoint)?.target).toBe("laptop-mini-b");
      expect((yield* instances[1]!.currentEndpoint)?.target).toBe("laptop-mini-b");
      expect(ensureCalls).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

describe("DeviceService.open failure cleanup", () => {
  const enabled = Layer.mergeAll(
    NodeCrypto.layer,
    serverSettingsLayerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
  );

  const fixture = (leased = false) =>
    Effect.gen(function* () {
      const stopped: string[] = [];
      const released: string[] = [];
      const phone = {
        id: "phone",
        platform: "ios" as const,
        name: "Phone",
        version: "1",
        booted: !leased,
        physical: false,
      };
      let running = false;
      let failRefresh = false;
      let hideLease = false;
      const ready: DeviceHost.DeviceHostAgentReady = {
        nodePath: "/node",
        agentDevice: null,
        hub: { origin: "http://hub.test" },
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run: () => Effect.die("unexpected command"),
        releaseAgentSession: (_, id) =>
          Effect.sync(() => {
            released.push(id);
          }),
        devices: {
          endsDevices: leased,
          list: Effect.suspend(() =>
            running && failRefresh
              ? Effect.fail(
                  new DeviceOperationError({
                    operation: "list",
                    reason: "request_failed",
                    cause: new Error("offline"),
                  }),
                )
              : Effect.succeed({
                  devices:
                    running && !hideLease
                      ? [phone, { ...phone, id: "lease", booted: true }]
                      : [phone],
                  detail: undefined,
                }),
          ),
          boot: () =>
            Effect.sync(() => {
              running = true;
              return "lease";
            }),
          attach: () => Effect.void,
          shutdown: ({ id }) =>
            Effect.sync(() => {
              stopped.push(id);
              running = false;
            }),
          screenshot: () => Effect.die("unexpected screenshot"),
        },
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: "host",
        label: "Host",
        summary: Effect.succeed({
          id: "host",
          label: "Host",
          kind: leased ? "eas" : "ssh",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: true,
        }),
        current: Effect.succeed(ready),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.succeed(ready),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
      const input = {
        hostId: host.id,
        threadId: ThreadId.make("caller"),
        deviceId: "phone",
        platform: phone.platform,
      };
      const failSetup = (during: Effect.Effect<unknown, DeviceError> = Effect.void) =>
        Effect.gen(function* () {
          const context = { workspaceRoot: "/project", failureScope: yield* Scope.Scope };
          yield* service.open(input, context);
          yield* during;
          return yield* Effect.fail("launcher failed");
        }).pipe(Effect.scoped, Effect.flip);
      return {
        service,
        input,
        released,
        stopped,
        failSetup,
        hideLease: () => {
          hideLease = true;
        },
        breakRefresh: () => {
          failRefresh = true;
        },
      };
    });

  it.effect(
    "retires only the failed agent open, leaving the simulator and other viewers running",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const other = yield* f.service.open({ ...f.input, threadId: ThreadId.make("viewer") });
        expect(yield* f.failSetup()).toBe("launcher failed");
        expect((yield* f.service.state).sessions).toEqual([other]);
        expect(f.released).toEqual(["phone"]);
        expect(f.stopped).toEqual([]);
      }).pipe(Effect.provide(enabled)),
  );

  it.effect("does not release an existing claim or a later reopen by the same thread", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.failSetup(f.service.open(f.input));
      const [viewer] = (yield* f.service.state).sessions;
      yield* f.failSetup();
      expect((yield* f.service.state).sessions[0]).toBe(viewer);
      expect(f.released).toEqual([]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect.each([
    { leased: false, firstFailsFirst: true },
    { leased: false, firstFailsFirst: false },
    { leased: true, firstFailsFirst: true },
    { leased: true, firstFailsFirst: false },
  ])(
    "rolls back two overlapping failed opens (leased $leased, first fails first $firstFailsFirst)",
    ({ leased, firstFailsFirst }) =>
      Effect.gen(function* () {
        const f = yield* fixture(leased);
        const first = yield* Scope.make();
        const second = yield* Scope.make();
        const opened = yield* f.service.open(f.input, { failureScope: first });
        yield* f.service.open({ ...f.input, deviceId: opened.deviceId }, { failureScope: second });
        const failed = Exit.fail("launcher failed");
        yield* Scope.close(firstFailsFirst ? first : second, failed);
        expect((yield* f.service.state).sessions).toHaveLength(1);
        yield* Scope.close(firstFailsFirst ? second : first, failed);
        expect((yield* f.service.state).sessions).toEqual([]);
        expect(f.stopped).toEqual(leased ? ["lease"] : []);
        expect(f.released).toEqual(leased ? [] : ["phone"]);
      }).pipe(Effect.provide(enabled)),
  );

  it.effect("restores an overlapping open that committed before its replacement failed", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      const viewer = yield* f.service.open(f.input, { failureScope: first });
      yield* f.service.open(f.input, { failureScope: second });
      yield* Scope.close(first, Exit.void);
      yield* Scope.close(second, Exit.fail("launcher failed"));
      expect((yield* f.service.state).sessions[0]).toBe(viewer);
      expect(f.released).toEqual([]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect("keeps a lease that a panel viewer still holds after both agent opens fail", () =>
    Effect.gen(function* () {
      const f = yield* fixture(true);
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      const { deviceId } = yield* f.service.open(f.input, { failureScope: first });
      yield* f.service.open({ ...f.input, deviceId }, { failureScope: second });
      const viewer = yield* f.service.open({
        ...f.input,
        deviceId,
        threadId: ThreadId.make("viewer"),
      });
      yield* Scope.close(first, Exit.fail("launcher failed"));
      yield* Scope.close(second, Exit.fail("launcher failed"));
      expect(f.stopped).toEqual([]);
      expect((yield* f.service.state).sessions).toEqual([viewer]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect("does not restore a replaced session once the thread has closed the device", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.open(f.input);
      yield* f.failSetup(f.service.close({ threadId: f.input.threadId }));
      expect((yield* f.service.state).sessions).toEqual([]);
      expect(f.released).toEqual(["phone"]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect.each([true, false])(
    "returns an allocated lease if setup fails (listing failure %s)",
    (listing) =>
      Effect.gen(function* () {
        const f = yield* fixture(true);
        if (listing) f.breakRefresh();
        const error = yield* f.failSetup();
        if (listing) expect(error).toMatchObject({ operation: "list" });
        else expect(error).toBe("launcher failed");
        expect(f.stopped).toEqual(["lease"]);
        expect((yield* f.service.state).sessions).toEqual([]);
      }).pipe(Effect.provide(enabled)),
  );

  it.effect("returns an allocated lease the listing did not show yet", () =>
    Effect.gen(function* () {
      const f = yield* fixture(true);
      f.hideLease();
      expect(yield* f.failSetup()).toBe("launcher failed");
      expect(f.stopped).toEqual(["lease"]);
      expect((yield* f.service.state).sessions).toEqual([]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect("keeps a new lease when another thread has since joined it", () =>
    Effect.gen(function* () {
      const f = yield* fixture(true);
      const viewer = ThreadId.make("viewer");
      yield* f.failSetup(f.service.open({ ...f.input, deviceId: "lease", threadId: viewer }));
      expect(f.stopped).toEqual([]);
      expect((yield* f.service.state).sessions.map((s) => s.threadId)).toEqual([viewer]);
    }).pipe(Effect.provide(enabled)),
  );

  it.effect(
    "does not mark a fixed-id simulator booted when shutdown overlaps boot, so the next open still boots",
    () =>
      Effect.gen(function* () {
        const hostId = DeviceHostId.make("local");
        const bootStarted = yield* Deferred.make<void>();
        const releaseBoot = yield* Deferred.make<void>();
        let bootCalls = 0;
        let attachCalls = 0;
        let powered = false;
        const device = () => ({
          id: "sim-race",
          name: "iPhone",
          platform: "ios" as const,
          version: "iOS 26",
          booted: powered,
          physical: false,
        });
        const ready: DeviceHost.DeviceHostReady = {
          nodePath: "/node",
          hub: { origin: "http://hub.test" },
          run: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
          helpers: { serveSimAxSettings: null, serveSimCli: null },
          devices: {
            fixedIdPlatforms: ["ios"],
            list: Effect.sync(() => ({ devices: [device()], detail: undefined })),
            boot: () =>
              Effect.gen(function* () {
                bootCalls += 1;
                if (bootCalls === 1) {
                  yield* Deferred.succeed(bootStarted, undefined);
                  yield* Deferred.await(releaseBoot);
                }
                powered = true;
                return "sim-race";
              }),
            attach: () =>
              Effect.sync(() => {
                attachCalls += 1;
              }),
            shutdown: () =>
              Effect.sync(() => {
                powered = false;
              }),
            screenshot: () => Effect.succeed(new Uint8Array()),
          },
        };
        const host: DeviceHost.DeviceHost["Service"] = {
          id: hostId,
          label: "This machine",
          summary: Effect.succeed({
            id: hostId,
            kind: "local",
            label: "This machine",
            platforms: [{ platform: "ios", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
          }),
          platformAvailability: () => Effect.succeed({ platform: "ios", available: true }),
          ensureReady: () => Effect.succeed(ready),
          ensureAgentReady: () => Effect.succeed({ ...ready, agentDevice: null }),
          current: Effect.succeed(ready),
          stopAgent: Effect.void,
          stop: Effect.void,
        };
        const service = yield* DeviceService.makeWithHosts(new Map([[hostId, host]]));
        yield* service.list;

        const opening = yield* Effect.forkChild(
          service
            .open({
              threadId: ThreadId.make("t1"),
              hostId,
              deviceId: "sim-race",
              platform: "ios",
            })
            .pipe(Effect.flip),
        );
        yield* Deferred.await(bootStarted);
        yield* service.shutdown({ hostId, deviceId: "sim-race", platform: "ios" });
        yield* Deferred.succeed(releaseBoot, undefined);

        const error = yield* Fiber.join(opening);
        expect(error).toMatchObject({
          _tag: "DeviceHostUnavailableError",
          reason: "The device was powered off while it was opening. Open it again.",
        });
        const afterRace = yield* service.state;
        expect(afterRace.sessions).toEqual([]);
        expect(afterRace.devices.find((entry) => entry.id === "sim-race")?.booted).toBe(false);

        const nextSession = yield* service.open({
          threadId: ThreadId.make("t2"),
          hostId,
          deviceId: "sim-race",
          platform: "ios",
        });
        expect(nextSession.deviceId).toBe("sim-race");
        expect(bootCalls).toBe(2);
        expect(attachCalls).toBe(0);
        expect(
          (yield* service.state).devices.find((entry) => entry.id === "sim-race")?.booted,
        ).toBe(true);
      }).pipe(Effect.provide(enabled)),
  );
});
