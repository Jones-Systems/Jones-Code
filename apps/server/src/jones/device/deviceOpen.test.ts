import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type DeviceError, DeviceOperationError } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as DeviceHost from "../../device/DeviceHost.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerSettings from "../../serverSettings.ts";

const enabled = Layer.mergeAll(
  NodeCrypto.layer,
  ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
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
                devices: running ? [phone, { ...phone, id: "lease", booted: true }] : [phone],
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
    expect((yield* f.service.state).sessions).toHaveLength(1);
    yield* f.failSetup();
    expect((yield* f.service.state).sessions).toHaveLength(1);
    expect(f.released).toEqual([]);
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

it.effect("keeps a new lease when another thread has since joined it", () =>
  Effect.gen(function* () {
    const f = yield* fixture(true);
    const viewer = ThreadId.make("viewer");
    yield* f.failSetup(f.service.open({ ...f.input, deviceId: "lease", threadId: viewer }));
    expect(f.stopped).toEqual([]);
    expect((yield* f.service.state).sessions.map((s) => s.threadId)).toEqual([viewer]);
  }).pipe(Effect.provide(enabled)),
);
