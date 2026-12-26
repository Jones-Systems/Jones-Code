/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  createDeviceMediaRouteManager,
  type DeviceMediaRoute,
} from "@t3tools/client-runtime/device/hub-access";
import type {
  DeviceStreamClient,
  DeviceStreamEvents,
  DeviceStreamTarget,
} from "@t3tools/client-runtime/device/stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { deviceStreamScreenAtom } from "../../components/device/deviceStreamScreen";
import {
  deviceStreamSessionAtom,
  type DeviceStreamLifecycle,
} from "../../components/device/deviceStreamSession";

const streams = vi.hoisted(
  () =>
    [] as {
      target: DeviceStreamTarget;
      events: DeviceStreamEvents;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      setMjpegImage: ReturnType<typeof vi.fn>;
    }[],
);
vi.mock("@t3tools/client-runtime/device/stream", () => ({
  createDeviceStreamClient: (
    target: DeviceStreamTarget,
    _sink: unknown,
    events: DeviceStreamEvents,
  ) => {
    const stream = { target, events, start: vi.fn(), stop: vi.fn(), setMjpegImage: vi.fn() };
    streams.push(stream);
    return stream as unknown as DeviceStreamClient;
  },
}));
vi.mock("@t3tools/client-runtime/device/frame", () => ({ createCanvasFrameSink: () => ({}) }));
vi.mock("~/state/device", () => ({ refreshDeviceHubAccess: vi.fn() }));

afterEach(() => {
  streams.length = 0;
  vi.unstubAllGlobals();
});

it("fences callbacks immediately when a route report retires an atom-owned stream", () => {
  vi.stubGlobal("document", { createElement: () => ({ style: {} }) });
  const registry = AtomRegistry.make();
  try {
    let retire = () => {};
    const unbind = vi.fn();
    const report = vi.fn<DeviceStreamLifecycle["report"]>((channel, connected) => {
      if (channel === "input" && !connected) retire();
    });
    const unauthorized = vi.fn();
    const lifecycle: DeviceStreamLifecycle = {
      bind: (stop) => {
        retire = stop;
        return unbind;
      },
      report,
      unauthorized,
    };
    const atom = deviceStreamSessionAtom({
      resolve: mSource,
      environmentId: EnvironmentId.make("test"),
      hostId: "host",
      platform: "ios",
      serveSimOnly: false,
      deviceId: "device",
      access: { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: false },
      viewId: "view",
      lifecycle,
    });
    registry.mount(deviceStreamScreenAtom("view"));
    registry.mount(atom);
    registry.get(atom);
    const stream = streams[0]!;
    expect(stream.start).toHaveBeenCalledOnce();
    stream.events.onStatus("streaming");
    stream.events.onInputConnected(true);
    stream.events.onMjpegFallback("http://current");
    stream.events.onScreen({ width: 400, height: 800, orientation: "portrait" });
    expect(registry.get(deviceStreamScreenAtom("view"))?.width).toBe(400);
    const connected = registry.get(atom);
    expect(connected.state.input.connected).toBe(true);
    stream.events.onInputConnected(false, "lost");
    expect(stream.stop).toHaveBeenCalledOnce();
    expect(registry.get(deviceStreamScreenAtom("view"))).toBeNull();
    const retired = registry.get(atom);
    expect(retired.state).toMatchObject({
      status: "connecting",
      input: { connected: false },
      mjpegUrl: null,
      screen: null,
      phoneUnavailable: false,
    });

    report.mockClear();
    stream.events.onStatus("error", "stale");
    stream.events.onInputConnected(true);
    stream.events.onScreen({ width: 800, height: 400, orientation: "landscape_right" });
    stream.events.onUnauthorized();
    stream.events.onMjpegFallback("http://stale");
    connected.reconnect();
    expect(report).not.toHaveBeenCalled();
    expect(unauthorized).not.toHaveBeenCalled();
    expect(stream.start).toHaveBeenCalledOnce();
    expect(registry.get(atom)).toBe(retired);
    expect(registry.get(deviceStreamScreenAtom("view"))).toBeNull();
    registry.dispose();
    expect(unbind).toHaveBeenCalledOnce();
    expect(stream.stop).toHaveBeenCalledOnce();
  } finally {
    registry.dispose();
  }
});

it("disposes a live stream registry without recreating cleared screen atoms", () => {
  vi.stubGlobal("document", { createElement: () => ({ style: {} }) });
  const registry = AtomRegistry.make();
  try {
    const atom = deviceStreamSessionAtom({
      resolve: mSource,
      environmentId: EnvironmentId.make("test"),
      hostId: "host",
      platform: "ios",
      serveSimOnly: false,
      deviceId: "device",
      viewId: "live-disposal",
      access: { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: false },
    });
    registry.mount(atom);
    registry.get(atom);
    const stream = streams[0]!;
    stream.events.onScreen({ width: 400, height: 800, orientation: "portrait" });
    expect(registry.get(deviceStreamScreenAtom("live-disposal"))?.width).toBe(400);
    expect(() => registry.dispose()).not.toThrow();
    expect(stream.stop).toHaveBeenCalledOnce();
    expect(registry.getNodes().size).toBe(0);
    expect(() =>
      stream.events.onScreen({ width: 800, height: 400, orientation: "landscape_right" }),
    ).not.toThrow();
    expect(registry.getNodes().size).toBe(0);
  } finally {
    registry.dispose();
  }
});

it("reveals a warmed screen and keeps its multipart image attached", () => {
  vi.stubGlobal("document", { createElement: () => ({ style: {} }) });
  const registry = AtomRegistry.make();
  try {
    const key = {
      resolve: mSource,
      environmentId: EnvironmentId.make("test"),
      hostId: "host",
      platform: "ios",
      serveSimOnly: false,
      deviceId: "device",
      viewId: "warm-disposal",
    } as const;
    const access = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: false };
    const selectedScreen = deviceStreamScreenAtom(key.viewId);
    registry.mount(selectedScreen);
    const current = deviceStreamSessionAtom({ ...key, access });
    registry.mount(current);
    streams[0]!.events.onScreen({ width: 400, height: 800, orientation: "portrait" });
    let reveal = () => {};
    const standby = deviceStreamSessionAtom({
      ...key,
      access: { ...access, httpBase: "http://standby" },
      lifecycle: {
        bind: (_stop, show) => {
          reveal = show;
          return () => {};
        },
        isSelected: () => false,
        report: () => {},
        unauthorized: () => {},
      },
    });
    registry.mount(standby);
    const replacement = streams[1]!;
    expect(streams[0]!.target.requireLiveReadiness).toBe(false);
    expect(replacement.target.requireLiveReadiness).toBe(true);
    replacement.events.onScreen({ width: 800, height: 400, orientation: "landscape_left" });
    replacement.events.onMjpegFallback("http://standby/video");
    expect(registry.get(selectedScreen)?.width).toBe(400);
    expect(replacement.setMjpegImage).toHaveBeenCalledExactlyOnceWith(registry.get(standby).image);
    reveal();
    expect(registry.get(selectedScreen)?.width).toBe(800);
    expect(replacement.start).toHaveBeenCalledOnce();
    expect(replacement.setMjpegImage).toHaveBeenCalledOnce();
  } finally {
    registry.dispose();
  }
});

const iceRetryDetail = "Device stream found no network candidates yet. Retrying…";
it.each([
  { platform: "ios", firstFrameAt: 8_500, detail: iceRetryDetail, hasFrame: false },
  { platform: "android", firstFrameAt: 5_500, detail: iceRetryDetail, hasFrame: false },
  {
    platform: "ios",
    firstFrameAt: 3_000,
    detail: "Device stream offer failed (409). Retrying…",
    hasFrame: false,
  },
  { platform: "ios", firstFrameAt: 2_500, detail: "Switching to WebRTC.", hasFrame: true },
] as const)(
  "promotes a warming $platform session after $detail",
  async ({ platform, firstFrameAt, detail, hasFrame }) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal("document", { createElement: () => ({ style: {} }) });
    const registry = AtomRegistry.make();
    const now = () => vi.getMockedSystemTime()!.getTime();
    const expiresAt = 300_000;
    const identity = { owner: "owner", generation: "generation" };
    let grants = 0;
    const routes: DeviceMediaRoute[] = [];
    const closeTunnel = vi.fn(async (_id: string) => {});
    let retireStandby: (() => void) | undefined;
    const onWarmRoute = vi.fn((access: DeviceHubAccess | null) => {
      if (!access) retireStandby?.();
    });
    const manager = createDeviceMediaRouteManager({
      platform,
      proxy: { httpBase: "http://proxy", wsBase: "ws://proxy", query: {}, credentials: false },
      hostId: "host",
      deviceId: "device",
      clientOrigin: "http://client",
      bridge: {
        openDeviceMediaTunnel: async () => ({
          id: `tunnel-${grants}`,
          httpBase: `http://tunnel-${grants}`,
        }),
        closeDeviceMediaTunnel: closeTunnel,
      },
      fetch: async (url) =>
        String(url).includes("/direct-access")
          ? Response.json({
              ...identity,
              target: "host",
              gatewayPort: 12345,
              grant: `grant-${++grants}`,
              expiresAt: now() + expiresAt,
            })
          : Response.json(identity),
      retire: () => {},
      onRoute: (route) => routes.push(route),
      onWarmRoute,
      refreshAccess: () => {},
      now,
    });
    try {
      await manager.start();
      const selected = routes.at(-1)!.access!;
      manager.report(selected, "video", true);
      manager.report(selected, "input", true);
      await vi.advanceTimersToNextTimerAsync();
      const access = onWarmRoute.mock.lastCall![0]!;
      const standby = deviceStreamSessionAtom({
        resolve: mSource,
        environmentId: EnvironmentId.make("test"),
        hostId: "host",
        platform,
        serveSimOnly: false,
        deviceId: "device",
        viewId: "warming-recovery",
        access,
        lifecycle: {
          bind: (retire) => {
            retireStandby = retire;
            return () => {
              retireStandby = undefined;
            };
          },
          isSelected: () => false,
          report: (channel, connected, detail) =>
            manager.report(access, channel, connected, detail),
          videoRecovering: () => manager.videoRecovering(access),
          unauthorized: () => manager.unauthorized(access),
        },
      });
      registry.mount(standby);
      const stream = streams[0]!;
      if (hasFrame) stream.events.onStatus("streaming");
      else stream.events.onInputConnected(true);
      await vi.advanceTimersByTimeAsync(2_000);
      stream.events.onStatus("connecting", detail, "recovering");
      if (hasFrame) stream.events.onInputConnected(true);
      expect(closeTunnel).not.toHaveBeenCalled();
      expect(stream.stop).not.toHaveBeenCalled();
      expect(registry.get(standby).state).toMatchObject({
        status: "connecting",
        detail,
        hasFrame,
      });

      await vi.advanceTimersByTimeAsync(firstFrameAt - 2_000);
      expect(routes.at(-1)).toMatchObject({ access: selected, phase: "connected" });
      stream.events.onStatus("streaming");
      expect(routes.at(-1)).toMatchObject({ access, phase: "connected" });
      expect(closeTunnel).toHaveBeenCalledExactlyOnceWith("tunnel-1");
      expect(stream.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(expiresAt - now());
      expect(routes.at(-1)?.access).toBe(access);
    } finally {
      manager.stop();
      registry.dispose();
      vi.useRealTimers();
    }
  },
);
