import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createDeviceMediaRouteManager,
  type DeviceMediaRoute,
  type DeviceMediaTunnelBridge,
} from "./mediaRoute.ts";
import type { DeviceHubAccess } from "../../device/hubAccess.ts";
import { createDeviceStreamClient, type DeviceStreamEvents } from "../../device/stream.ts";

const proxy: DeviceHubAccess = {
  httpBase: "https://vps.example/api/device-hub",
  wsBase: "wss://vps.example/api/device-hub",
  query: { wsTicket: "vps-ticket", hostId: "mini" },
  credentials: false,
};
const grant = {
  target: "mini",
  gatewayPort: 12345,
  owner: "owner",
  generation: "generation-1",
  grant: "restricted-media-grant",
  expiresAt: 300_000,
};
const tunnel = { id: "tunnel-1", httpBase: "http://127.0.0.1:32123/api/device-hub" };
const IOS_RENEWAL_INTERVAL_MS = grant.expiresAt - 45_000;
const managers: Array<ReturnType<typeof createDeviceMediaRouteManager>> = [];

function controlled<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function setup(
  options: {
    proxy?: DeviceHubAccess;
    unsupported?: boolean;
    fetch?: typeof globalThis.fetch;
    open?: DeviceMediaTunnelBridge["openDeviceMediaTunnel"];
    retire?: () => void;
    platform?: "ios" | "android";
    renew?: boolean;
    renewProxyAccess?: (signal: AbortSignal) => Promise<DeviceHubAccess | null>;
  } = {},
) {
  const routes: DeviceMediaRoute[] = [];
  const receipts: Array<(route: DeviceMediaRoute) => void> = [];
  const order: string[] = [];
  const close = vi.fn(async (id: string) => {
    order.push(`close:${id}`);
  });
  const open = vi.fn(options.open ?? (async () => tunnel));
  const fetch = vi.fn(
    options.fetch ??
      (async (url) => {
        return String(url).includes("/direct-access")
          ? Response.json(grant)
          : Response.json({ owner: grant.owner, generation: grant.generation });
      }),
  );
  const refreshAccess = vi.fn();
  const onWarmRoute = vi.fn<(access: DeviceHubAccess | null) => void>();
  const manager = createDeviceMediaRouteManager({
    proxy: options.proxy ?? proxy,
    hostId: "mini",
    deviceId: "simulator",
    platform: options.platform ?? "ios",
    clientOrigin: "https://client.example",
    ...(options.unsupported
      ? {}
      : {
          bridge: { openDeviceMediaTunnel: open, closeDeviceMediaTunnel: close },
        }),
    fetch,
    // Grant deadlines share the Vitest fake timer clock.
    now: () => vi.getMockedSystemTime()!.getTime(),
    retire: () => {
      order.push("retire");
      options.retire?.();
    },
    onRoute: (route) => {
      routes.push(route);
      if (options.renew) order.push(`route:${route.access?.httpBase ?? "none"}`);
      for (const resolve of receipts.splice(0)) resolve(route);
    },
    ...(options.renew ? { onWarmRoute } : {}),
    ...(options.renewProxyAccess ? { renewProxyAccess: options.renewProxyAccess } : {}),
    refreshAccess,
  });
  managers.push(manager);
  const current = () => routes.at(-1)!;
  const nextRoute = () =>
    new Promise<DeviceMediaRoute>((resolve) => {
      receipts.push(resolve);
    });
  const ready = () => {
    manager.report(current().access!, "video", true);
    manager.report(current().access!, "input", true);
  };
  return {
    manager,
    routes,
    order,
    fetch,
    open,
    close,
    refreshAccess,
    current,
    nextRoute,
    ready,
    onWarmRoute,
  };
}

function setupStreamRoute(options?: Parameters<typeof setup>[0]) {
  const decoders: Decoder[] = [];
  class Decoder {
    static isConfigSupported = vi.fn(async () => ({ supported: true }));
    state = "unconfigured";
    decodeQueueSize = 0;
    readonly callbacks: VideoDecoderInit;
    constructor(callbacks: VideoDecoderInit) {
      this.callbacks = callbacks;
      decoders.push(this);
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      this.callbacks.output({
        displayWidth: 100,
        displayHeight: 200,
        close: () => {},
      } as VideoFrame);
    }
    close() {
      this.state = "closed";
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  // A legacy Android host explicitly advertises AVCC, keeping this fixture on its real WebCodecs path.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ stream: { transport: "avcc" } })),
  );
  const sockets: FakeSocket[] = [];
  let socketStarted = controlled<void>();
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      socketStarted.resolve();
    }
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  let client: ReturnType<typeof createDeviceStreamClient> | null = null;
  const run = setup({
    ...options,
    platform: "android",
    retire: () => {
      client?.stop();
      client = null;
    },
  });
  const attach = async (access: DeviceHubAccess, standby = false) => {
    socketStarted = controlled<void>();
    const started = socketStarted;
    const attached = createDeviceStreamClient(
      { platform: "android", deviceId: "simulator", access },
      { present: () => true },
      {
        onStatus: (status, detail) =>
          run.manager.report(access, "video", status === "streaming", detail),
        onInputConnected: (connected, detail) =>
          run.manager.report(access, "input", connected, detail),
        onVideoRecovering: () => run.manager.videoRecovering(access),
        onUnauthorized: () => run.manager.unauthorized(access),
        onScreen: () => {},
        onMjpegFallback: () => {},
      },
    );
    if (!standby) client = attached;
    attached.start();
    await started.promise;
    return attached;
  };
  return { ...run, attach, sockets, decoders, Decoder };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("device media route", () => {
  it.each([false, true])(
    "sends each direct access selector once (cookies: %s)",
    async (cookies) => {
      const run = setup({
        proxy: cookies ? { ...proxy, credentials: true, query: { hostId: "mini" } } : proxy,
      });
      await run.manager.start();
      const [url, init] = run.fetch.mock.calls[0]!;
      const params = new URL(String(url)).searchParams;
      expect(params.getAll("hostId")).toEqual(["mini"]);
      expect(params.getAll("deviceId")).toEqual(["simulator"]);
      expect(params.getAll("platform")).toEqual(["ios"]);
      expect(params.getAll("clientOrigin")).toEqual(["https://client.example"]);
      expect(params.getAll("wsTicket")).toEqual(cookies ? [] : ["vps-ticket"]);
      expect(init?.credentials).toBe(cookies ? "include" : "omit");
    },
  );

  it("uses direct video when the client clock is slightly behind the server", async () => {
    vi.setSystemTime(-1000);
    const run = setup();
    await run.manager.start();
    expect(run.current()).toMatchObject({ kind: "direct", phase: "connecting" });
    expect(run.open).toHaveBeenCalledOnce();
  });

  it("keeps old desktop/web clients on authenticated VPS access without opening a tunnel", async () => {
    const run = setup({ unsupported: true });
    await run.manager.start();
    expect(run.current()).toMatchObject({ access: proxy, kind: "proxy", phase: "connecting" });
    expect(run.fetch).not.toHaveBeenCalled();
    expect(run.open).not.toHaveBeenCalled();
    run.ready();
    expect(run.current().phase).toBe("connected");
    run.manager.stop();
  });

  it("uses restricted credentials for direct video and input and requires both to connect", async () => {
    const run = setup();
    await run.manager.start();
    const selected = run.current().access!;
    expect(run.current()).toMatchObject({
      kind: "direct",
      phase: "connecting",
      generation: grant.generation,
    });
    expect(selected).toEqual({
      httpBase: tunnel.httpBase,
      wsBase: tunnel.httpBase.replace(/^http/, "ws"),
      query: {
        grant: grant.grant,
        hostId: "mini",
        clientOrigin: "https://client.example",
      },
      credentials: false,
    });
    expect(String(run.fetch.mock.calls[0]![0])).toContain("wsTicket=vps-ticket");
    expect(String(run.fetch.mock.calls[0]![0])).toContain(
      "clientOrigin=https%3A%2F%2Fclient.example",
    );
    expect(String(run.fetch.mock.calls[1]![0])).toBe(
      `${tunnel.httpBase}/readyz?grant=${grant.grant}&hostId=mini&clientOrigin=https%3A%2F%2Fclient.example`,
    );
    expect(String(run.fetch.mock.calls[1]![0])).not.toContain("vps-ticket");
    run.manager.report(selected, "video", true);
    expect(run.current().phase).toBe("connecting");
    run.manager.report(selected, "input", true);
    expect(run.current().phase).toBe("connected");
    run.manager.stop();
    expect(run.order.slice(-2)).toEqual(["retire", "close:tunnel-1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { platform: "ios", timeout: 15_000 },
    { platform: "android", timeout: 6_000 },
  ] as const)(
    "falls back on $platform when the authenticated probe succeeds but input never connects",
    async ({ platform, timeout }) => {
      const run = setup({ platform });
      await run.manager.start();
      const stale = run.current().access!;
      run.manager.report(stale, "video", true);
      await vi.advanceTimersByTimeAsync(timeout - 1);
      expect(run.current().access).toBe(stale);
      await vi.advanceTimersByTimeAsync(1);
      expect(run.current()).toMatchObject({
        kind: "proxy",
        access: proxy,
        reason: "Direct video or input did not connect.",
      });
      expect(run.close).toHaveBeenCalledWith(tunnel.id);
      const count = run.routes.length;
      run.manager.report(stale, "input", true);
      run.manager.unauthorized(stale);
      expect(run.routes).toHaveLength(count);
      expect(run.refreshAccess).not.toHaveBeenCalled();
      run.manager.stop();
    },
  );

  it("keeps the direct iOS route while both capture settings calls take four seconds", async () => {
    const run = setup({ platform: "ios" });
    await run.manager.start();
    const access = run.current().access!;
    run.manager.report(access, "input", true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(run.current()).toMatchObject({ access, kind: "direct", phase: "connecting" });
    expect(run.close).not.toHaveBeenCalled();
    expect(run.fetch).toHaveBeenCalledTimes(2);

    run.manager.report(access, "video", true);
    expect(run.current()).toMatchObject({ access, kind: "direct", phase: "connected" });
  });

  it("lets direct startup finish when input connects during video recovery", async () => {
    const run = setup({ platform: "android" });
    await run.manager.start();
    const access = run.current().access!;
    run.manager.videoRecovering(access);
    await vi.advanceTimersByTimeAsync(3_000);
    run.manager.report(access, "input", true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(run.current()).toMatchObject({ access, kind: "direct", phase: "connecting" });
    expect(run.close).not.toHaveBeenCalled();

    run.manager.report(access, "video", true);
    expect(run.current()).toMatchObject({ access, kind: "direct", phase: "connected" });
  });

  it("retires direct input immediately after a transport failure and ignores its stale events", async () => {
    const run = setup();
    await run.manager.start();
    run.ready();
    const stale = run.current().access!;
    run.manager.report(stale, "input", false, "socket refused");
    expect(run.current()).toMatchObject({ access: null, kind: "direct", phase: "connecting" });
    expect(run.order.at(-1)).toBe("retire");
    expect(run.close).not.toHaveBeenCalled();
    await run.nextRoute();
    expect(run.current().access).toBe(proxy);
    expect(run.order.slice(-2)).toEqual(["retire", "close:tunnel-1"]);
    const count = run.routes.length;
    run.manager.report(stale, "video", true);
    expect(run.routes).toHaveLength(count);
    run.manager.stop();
  });

  it.each([
    { status: 401, first: "video" },
    { status: 401, first: "input" },
    { status: 403, first: "video" },
    { status: 403, first: "input" },
    { status: 503, first: "video" },
    { status: 503, first: "input" },
  ] as const)(
    "classifies same-grant $status after $first loss and serializes concurrent channel events",
    async ({ status, first }) => {
      const run = setup();
      await run.manager.start();
      run.ready();
      const access = run.current().access!;
      const response = controlled<Response>();
      run.fetch.mockImplementationOnce(() => {
        expect(run.order.at(-1)).toBe("retire");
        return response.promise;
      });
      const retirements = run.order.length;
      run.manager.report(access, first, false);
      run.manager.report(access, first === "video" ? "input" : "video", false, "closed");
      run.manager.report(access, "video", true);
      run.manager.report(access, "input", true);
      expect(run.current()).toMatchObject({ access: null, kind: "direct", phase: "connecting" });
      expect(run.order.slice(retirements)).toEqual(["retire"]);
      expect(run.open).toHaveBeenCalledOnce();
      expect(run.close).not.toHaveBeenCalled();
      expect(run.fetch).toHaveBeenCalledTimes(3);
      const [url, options] = run.fetch.mock.calls[2]!;
      expect(new URL(String(url)).searchParams).toEqual(new URLSearchParams(access.query));
      expect(new URL(String(url)).pathname).toBe("/api/device-hub/readyz");
      expect(String(url)).not.toContain("vps-ticket");
      expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
      const classified = run.nextRoute();
      response.resolve(new Response(null, { status }));
      await classified;
      if (status === 503) {
        expect(run.current()).toMatchObject({ access: proxy, kind: "proxy", phase: "connecting" });
        expect(run.refreshAccess).not.toHaveBeenCalled();
      } else {
        expect(run.current()).toMatchObject({ access: null, phase: "denied" });
        expect(run.routes.some((route) => route.access === proxy)).toBe(false);
        expect(run.refreshAccess).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
      run.manager.stop();
      expect(run.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["network", "redirect", "malformed", "identity", "healthy"] as const)(
    "uses authenticated fallback after a same-grant %s result",
    async (outcome) => {
      const run = setup();
      await run.manager.start();
      run.ready();
      run.fetch.mockImplementationOnce(async () => {
        if (outcome === "network") throw new TypeError("network unavailable");
        if (outcome === "redirect") return new Response(null, { status: 302 });
        if (outcome === "malformed") return new Response("not JSON");
        return Response.json({
          owner: grant.owner,
          generation: outcome === "identity" ? "replacement" : grant.generation,
        });
      });
      run.manager.report(run.current().access!, "video", false, "MJPEG ended");
      await run.nextRoute();
      expect(run.current()).toMatchObject({ access: proxy, kind: "proxy" });
      expect(run.refreshAccess).not.toHaveBeenCalled();
      expect(run.open).toHaveBeenCalledOnce();
      expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
      run.manager.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("refreshes locally expired access on loss without probing or selecting proxy", async () => {
    const run = setup();
    await run.manager.start();
    run.ready();
    vi.setSystemTime(grant.expiresAt);
    run.manager.report(run.current().access!, "video", false);
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(run.fetch).toHaveBeenCalledTimes(2);
    expect(run.refreshAccess).toHaveBeenCalledOnce();
    expect(run.routes.some((route) => route.access === proxy)).toBe(false);
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    run.manager.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("denies when the same grant expires during a pending loss check", async () => {
    const run = setup({
      fetch: async (url) =>
        String(url).includes("/direct-access")
          ? Response.json({ ...grant, expiresAt: 2_000 })
          : Response.json({ owner: grant.owner, generation: grant.generation }),
    });
    await run.manager.start();
    run.ready();
    const response = controlled<Response>();
    run.fetch.mockImplementationOnce(() => response.promise);
    run.manager.report(run.current().access!, "input", false, "closed");
    const signal = run.fetch.mock.calls[2]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(signal.aborted).toBe(true);
    expect(run.refreshAccess).toHaveBeenCalledOnce();
    response.resolve(new Response(null, { status: 503 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.routes.some((route) => route.access === proxy)).toBe(false);
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    run.manager.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hung loss check and ignores a late denial after fallback", async () => {
    const run = setup();
    await run.manager.start();
    run.ready();
    const response = controlled<Response>();
    run.fetch.mockImplementationOnce(() => response.promise);
    run.manager.report(run.current().access!, "video", false, "MJPEG ended");
    const signal = run.fetch.mock.calls[2]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.current().access).toBeNull();
    expect(run.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.current().access).toBe(proxy);
    expect(signal.aborted).toBe(true);
    const count = run.routes.length;
    response.resolve(new Response(null, { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.routes).toHaveLength(count);
    expect(run.refreshAccess).not.toHaveBeenCalled();
    expect(run.open).toHaveBeenCalledOnce();
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    run.manager.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([403, 503])(
    "lets explicit authorization denial cancel a pending %s check",
    async (status) => {
      const run = setup();
      await run.manager.start();
      run.ready();
      const access = run.current().access!;
      const response = controlled<Response>();
      run.fetch.mockImplementationOnce(() => response.promise);
      run.manager.report(access, "video", false);
      const signal = run.fetch.mock.calls[2]![1]!.signal!;
      run.manager.unauthorized(access);
      expect(run.current()).toMatchObject({ access: null, phase: "denied" });
      expect(signal.aborted).toBe(true);
      const count = run.routes.length;
      response.resolve(new Response(null, { status }));
      await vi.advanceTimersByTimeAsync(0);
      run.manager.report(access, "input", false, "closed 1008");
      run.manager.unauthorized(access);
      expect(run.routes).toHaveLength(count);
      expect(run.refreshAccess).toHaveBeenCalledOnce();
      expect(run.routes.some((route) => route.access === proxy)).toBe(false);
      expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
      run.manager.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["same", "changed"] as const)(
    "discards a superseded loss check with a %s gateway generation",
    async (replacementKind) => {
      let opened = 0;
      const run = setup({ open: async () => ({ ...tunnel, id: `tunnel-${++opened}` }) });
      await run.manager.start();
      run.ready();
      const old = run.current().access!;
      const response = controlled<Response>();
      run.fetch.mockImplementationOnce(() => response.promise);
      run.manager.report(old, "video", false);
      const signal = run.fetch.mock.calls[2]![1]!.signal!;
      const generation = replacementKind === "same" ? grant.generation : "generation-2";
      run.fetch.mockResolvedValueOnce(Response.json({ ...grant, generation }));
      run.fetch.mockResolvedValueOnce(Response.json({ owner: grant.owner, generation }));
      await run.manager.start();
      expect(signal.aborted).toBe(true);
      expect(run.current()).toMatchObject({ kind: "direct", generation });
      const replacement = run.current().access;
      const count = run.routes.length;
      response.resolve(new Response(null, { status: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      run.manager.report(old, "input", false, "closed");
      run.manager.unauthorized(old);
      expect(run.current().access).toBe(replacement);
      expect(run.routes).toHaveLength(count);
      expect(run.refreshAccess).not.toHaveBeenCalled();
      expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-1");
      run.manager.stop();
      expect(run.close.mock.calls).toEqual([["tunnel-1"], ["tunnel-2"]]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("discards identity parsing that completes after a loss check is superseded", async () => {
    const run = setup();
    await run.manager.start();
    run.ready();
    const body = controlled<unknown>();
    const reading = controlled<void>();
    const response = Response.json({});
    vi.spyOn(response, "json").mockImplementation(() => {
      reading.resolve(undefined);
      return body.promise;
    });
    run.fetch.mockResolvedValueOnce(response);
    run.manager.report(run.current().access!, "input", false, "closed");
    await reading.promise;
    await run.manager.start();
    const replacement = run.current().access;
    const count = run.routes.length;
    body.resolve({ owner: "stale-owner", generation: "stale-generation" });
    await vi.advanceTimersByTimeAsync(0);
    expect(run.current().access).toBe(replacement);
    expect(run.routes).toHaveLength(count);
    expect(run.refreshAccess).not.toHaveBeenCalled();
    run.manager.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a pending loss check and closes its retained tunnel once when stopped", async () => {
    const run = setup();
    await run.manager.start();
    run.ready();
    const response = controlled<Response>();
    run.fetch.mockImplementationOnce(() => response.promise);
    run.manager.report(run.current().access!, "video", false);
    const signal = run.fetch.mock.calls[2]![1]!.signal!;
    const count = run.routes.length;
    run.manager.stop();
    run.manager.stop();
    expect(signal.aborted).toBe(true);
    response.resolve(new Response(null, { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.routes).toHaveLength(count);
    expect(run.refreshAccess).not.toHaveBeenCalled();
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1008, 1013])(
    "preserves WebSocket close %s disposition during stream retirement",
    async (code) => {
      const run = setupStreamRoute();
      await run.manager.start();
      const access = run.current().access!;
      const stream = await run.attach(access);
      const socket = run.sockets[0]!;
      expect(new URL(socket.url).searchParams.get("clientOrigin")).toBe("https://client.example");
      socket.onopen?.();
      run.ready();
      const response = controlled<Response>();
      run.fetch.mockImplementationOnce(() => response.promise);
      socket.onclose?.({ code, reason: code === 1008 ? "unauthorized" : "admission unavailable" });
      if (code === 1008) {
        expect(run.current()).toMatchObject({ access: null, phase: "denied" });
        expect(run.fetch).toHaveBeenCalledTimes(2);
        expect(run.refreshAccess).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } else {
        expect(run.current()).toMatchObject({ access: null, kind: "direct", phase: "connecting" });
        expect(run.fetch).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(1);
        const classified = run.nextRoute();
        response.resolve(new Response(null, { status: 503 }));
        await classified;
        expect(run.current()).toMatchObject({ access: proxy, kind: "proxy" });
        expect(run.refreshAccess).not.toHaveBeenCalled();
      }
      stream.sendTouch("begin", 0.2, 0.8);
      stream.sendKey({ key: "a", code: "KeyA" } as KeyboardEvent, "down");
      expect(socket.send).not.toHaveBeenCalled();
      run.manager.report(access, "video", false, "video also ended");
      expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
      run.manager.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("stops the old input synchronously and never replays gestures or keys onto proxy", async () => {
    const run = setupStreamRoute();
    await run.manager.start();
    const old = await run.attach(run.current().access!);
    const socket = run.sockets[0]!;
    socket.onopen?.();
    run.ready();
    old.sendTouch("begin", 0.2, 0.8);
    old.sendKey({ key: "a", code: "KeyA" } as KeyboardEvent, "down");
    expect(socket.send).toHaveBeenCalledTimes(2);
    const response = controlled<Response>();
    run.fetch.mockImplementationOnce(() => response.promise);
    run.manager.report(run.current().access!, "video", false, "video ended");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(run.current().access).toBeNull();
    old.sendTouch("move", 0.4, 0.6);
    old.sendTouch("end", 0.4, 0.6);
    old.sendKey({ key: "b", code: "KeyB" } as KeyboardEvent, "down");
    expect(socket.send).toHaveBeenCalledTimes(2);
    const classified = run.nextRoute();
    response.resolve(new Response(null, { status: 503 }));
    await classified;
    const replacement = await run.attach(run.current().access!);
    const proxySocket = run.sockets[1]!;
    proxySocket.onopen?.();
    expect(run.sockets).toHaveLength(2);
    expect(new URL(proxySocket.url).searchParams.get("wsTicket")).toBe("vps-ticket");
    expect(new URL(proxySocket.url).searchParams.has("grant")).toBe(false);
    expect(proxySocket.send).not.toHaveBeenCalled();
    old.sendTouch("end", 0.4, 0.6);
    old.sendKey({ key: "c", code: "KeyC" } as KeyboardEvent, "down");
    expect(proxySocket.send).not.toHaveBeenCalled();
    replacement.sendTouch("begin", 0.1, 0.9);
    expect(proxySocket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "touch", action: "down", x: 0.1, y: 0.9 })],
    ]);
    expect(run.open).toHaveBeenCalledOnce();
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    run.manager.stop();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(proxySocket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an overloaded Android decoder on its direct route until the frame deadline", async () => {
    const run = setupStreamRoute();
    await run.manager.start();
    const direct = run.current().access!;
    await run.attach(direct);
    const socket = run.sockets[0]!;
    socket.onopen?.();
    const packet = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 1, 0x65]).buffer;
    const keyframe = () => socket.onmessage?.({ data: packet });
    keyframe();
    await vi.advanceTimersByTimeAsync(0);
    keyframe();
    expect(run.current()).toMatchObject({ access: direct, phase: "connected" });

    run.decoders[0]!.decodeQueueSize = 100;
    keyframe();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(run.current()).toMatchObject({ access: direct, phase: "connected" });
    expect(run.close).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    expect(run.fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(run.current()).toMatchObject({ access: proxy, kind: "proxy" });
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
  });

  it.each([401, 403])(
    "refreshes current VPS access on denial %s without opening a proxy route",
    async (status) => {
      const run = setup({ fetch: async () => new Response(null, { status }) });
      await run.manager.start();
      expect(run.current()).toMatchObject({ access: null, phase: "denied" });
      expect(run.routes.some((route) => route.access === proxy)).toBe(false);
      expect(run.refreshAccess).toHaveBeenCalledOnce();
      expect(run.open).not.toHaveBeenCalled();
      run.manager.stop();
    },
  );

  it("refreshes an expired grant before opening any tunnel", async () => {
    const run = setup({ fetch: async () => Response.json({ ...grant, expiresAt: 0 }) });
    await run.manager.start();
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(run.open).not.toHaveBeenCalled();
    expect(run.refreshAccess).toHaveBeenCalledOnce();
    run.manager.stop();
  });

  it("bounds an unresolved authenticated request and ignores its late response", async () => {
    let finish!: (value: Response) => void;
    const run = setup({
      fetch: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const started = run.manager.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.current()).toMatchObject({ access: proxy, kind: "proxy" });
    finish(Response.json(grant));
    await started;
    expect(run.open).not.toHaveBeenCalled();
    run.manager.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes a tunnel and refreshes access when the direct probe is denied", async () => {
    const run = setup({
      fetch: async (url) =>
        String(url).includes("/direct-access")
          ? Response.json(grant)
          : new Response(null, { status: 403 }),
    });
    await run.manager.start();
    expect(run.current().phase).toBe("denied");
    expect(run.close).toHaveBeenCalledWith(tunnel.id);
    expect(run.refreshAccess).toHaveBeenCalledOnce();
    run.manager.stop();
  });

  it("does not downgrade explicit stream authorization denial to proxy fallback", async () => {
    const run = setup();
    await run.manager.start();
    const access = run.current().access!;
    run.ready();
    run.manager.unauthorized(access);
    run.manager.report(access, "input", false, "unauthorized");
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(run.refreshAccess).toHaveBeenCalledOnce();
    run.manager.stop();
  });

  it.each([
    { owner: "another-owner", generation: grant.generation },
    { owner: grant.owner, generation: "another-generation" },
  ])("rejects a host whose owner or generation changed", async (identity) => {
    const run = setup({
      fetch: async (url) =>
        String(url).includes("/direct-access") ? Response.json(grant) : Response.json(identity),
    });
    await run.manager.start();
    expect(run.current()).toMatchObject({ access: proxy, kind: "proxy" });
    expect(run.close).toHaveBeenCalledWith(tunnel.id);
    run.manager.stop();
  });

  it("falls back on unreachable direct transport and retries with bounded backoff", async () => {
    const run = setup({
      fetch: async () => {
        throw new Error("network unavailable");
      },
    });
    await run.manager.start();
    expect(run.current().access).toBe(proxy);
    run.ready();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.fetch).toHaveBeenCalledTimes(2);
    expect(run.current().phase).toBe("connected");
    expect(run.order.filter((event) => event === "retire")).toHaveLength(1);
    run.ready();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.fetch).toHaveBeenCalledTimes(3);
    run.manager.stop();
  });

  it("uses proxy when the host has no direct configuration and does not retry it", async () => {
    const run = setup({ fetch: async () => new Response(null, { status: 204 }) });
    await run.manager.start();
    expect(run.current()).toMatchObject({ kind: "proxy", access: proxy });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.fetch).toHaveBeenCalledOnce();
    expect(run.open).not.toHaveBeenCalled();
    run.manager.stop();
  });

  it("times out pending fetch and closes a tunnel that opens after fallback", async () => {
    let finish!: (value: typeof tunnel) => void;
    let notify!: () => void;
    const opened = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const run = setup({
      open: () =>
        new Promise((resolve) => {
          finish = resolve;
          notify();
        }),
    });
    const started = run.manager.start();
    await opened;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.current().access).toBe(proxy);
    finish(tunnel);
    await started;
    expect(run.close).toHaveBeenCalledWith(tunnel.id);
    expect(run.routes.some((route) => route.kind === "direct")).toBe(false);
    run.manager.stop();
  });

  it("closes a late tunnel after hiding the panel without publishing stale access", async () => {
    let finish!: (value: typeof tunnel) => void;
    let notify!: () => void;
    const opened = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const run = setup({
      open: () =>
        new Promise((resolve) => {
          finish = resolve;
          notify();
        }),
    });
    const started = run.manager.start();
    await opened;
    run.manager.stop();
    finish(tunnel);
    await started;
    expect(run.routes).toHaveLength(0);
    expect(run.close).toHaveBeenCalledWith(tunnel.id);
    expect(vi.getTimerCount()).toBe(0);
  });

  function renewalOptions(): Parameters<typeof setup>[0] {
    let leases = 0;
    return {
      renew: true,
      open: async () => ({
        id: `tunnel-${++leases}`,
        httpBase: `http://127.0.0.1:${32_122 + leases}/api/device-hub`,
      }),
      fetch: async (url) =>
        String(url).includes("/direct-access")
          ? Response.json({
              ...grant,
              grant: `grant-${leases + 1}`,
              expiresAt: vi.getMockedSystemTime()!.getTime() + 300_000,
            })
          : Response.json({ owner: grant.owner, generation: grant.generation }),
    };
  }

  const renewingRoute = () => setup(renewalOptions());

  it("hands off to Android SEMU when decoder negotiation restarts during renewal", async () => {
    const run = setupStreamRoute(renewalOptions());
    await run.manager.start();
    const oldAccess = run.current().access!;
    await run.attach(oldAccess);
    const accessUnit = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 1, 0x65]);
    const packet = new Uint8Array(16 + accessUnit.length);
    const header = new DataView(packet.buffer);
    header.setUint32(0, 0x53454d55); // SEMU
    header.setUint8(4, 1);
    header.setUint8(5, 1);
    header.setBigUint64(8, 123_456n);
    packet.set(accessUnit, 16);
    const oldSocket = run.sockets[0]!;
    oldSocket.onopen?.();
    oldSocket.onmessage?.({ data: packet.buffer });
    await vi.advanceTimersByTimeAsync(0);
    oldSocket.onmessage?.({ data: packet.buffer });
    const selected = run.current();
    expect(selected).toMatchObject({ access: oldAccess, kind: "direct", phase: "connected" });

    await vi.advanceTimersToNextTimerAsync();
    const renewedAt = vi.getMockedSystemTime()!.getTime();
    const replacement = run.onWarmRoute.mock.lastCall![0]!;
    const standby = await run.attach(replacement, true);
    try {
      const newSocket = run.sockets[1]!;
      const socketUrl = new URL(newSocket.url);
      expect(`${socketUrl.origin}${socketUrl.pathname}`).toBe(
        `${replacement.wsBase}/vendor/serve-emu/ws`,
      );
      expect(socketUrl.searchParams.get("grant")).toBe("grant-2");
      expect(socketUrl.searchParams.get("frame-meta")).toBe("1");
      newSocket.onopen?.();
      await vi.advanceTimersByTimeAsync(7_000);
      expect(run.current()).toBe(selected);
      expect(run.close).not.toHaveBeenCalled();

      const probe = controlled<{ supported: boolean }>();
      run.Decoder.isConfigSupported.mockReturnValueOnce(probe.promise);
      newSocket.onmessage?.({ data: packet.buffer });
      newSocket.onmessage?.({ data: JSON.stringify({ type: "video-session" }) });
      probe.resolve({ supported: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.decoders).toHaveLength(1);
      expect(run.current()).toBe(selected);
      expect(oldSocket.close).not.toHaveBeenCalled();

      newSocket.onmessage?.({ data: packet.buffer });
      await vi.advanceTimersByTimeAsync(0);
      newSocket.onmessage?.({ data: packet.buffer });
      expect(EncodedVideoChunk).toHaveBeenLastCalledWith({
        type: "key",
        timestamp: 123_456,
        data: accessUnit,
      });
      expect(run.current()).toMatchObject({
        access: replacement,
        kind: "direct",
        phase: "connected",
      });
      expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-1");
      expect(oldSocket.close).toHaveBeenCalledOnce();
      expect(newSocket.close).not.toHaveBeenCalled();
      expect(renewedAt).toBe(grant.expiresAt - 24_000);
      await vi.advanceTimersByTimeAsync(grant.expiresAt - vi.getMockedSystemTime()!.getTime());
      expect(run.current().access).toBe(replacement);
    } finally {
      standby.stop();
    }
  });

  function webRtcStandby(
    run: ReturnType<typeof setup>,
    access: DeviceHubAccess,
    platform: "ios" | "android",
    options?: {
      initialIceState?: RTCIceGatheringState;
      retryIceState?: RTCIceGatheringState;
      image?: HTMLImageElement;
    },
  ) {
    const peers: Peer[] = [];
    class Peer extends EventTarget {
      readonly iceGatheringState =
        peers.length === 0
          ? (options?.initialIceState ?? "gathering")
          : (options?.retryIceState ?? "complete");
      readonly localDescription = { type: "offer", sdp: "offer-sdp" };
      ontrack: ((event: { streams: object[] }) => void) | null = null;
      createOffer = async () => this.localDescription;
      setLocalDescription = async () => {};
      setRemoteDescription = vi.fn(async () => {});
      addTransceiver = () => ({});
      close = vi.fn();
      constructor() {
        super();
        peers.push(this);
      }
    }
    let paintFrame: (() => void) | undefined;
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
    vi.stubGlobal("document", {
      createElement: () => ({
        style: {},
        videoWidth: 100,
        videoHeight: 200,
        setAttribute: () => {},
        remove: () => {},
        play: async () => {},
        requestVideoFrameCallback: (callback: () => void) => {
          paintFrame = callback;
        },
      }),
      body: { append: () => {} },
    });
    const onStatus = vi.fn<DeviceStreamEvents["onStatus"]>((status, detail, reason) => {
      if (reason === "recovering") run.manager.videoRecovering(access);
      else run.manager.report(access, "video", status === "streaming", detail);
    });
    const client = createDeviceStreamClient(
      { platform, deviceId: "simulator", access, videoOnly: true, requireLiveReadiness: true },
      { present: () => true },
      {
        onStatus,
        onInputConnected: (connected, detail) =>
          run.manager.report(access, "input", connected, detail),
        onUnauthorized: () => run.manager.unauthorized(access),
        onScreen: () => {},
        onMjpegFallback: () => client.setMjpegImage(options?.image ?? null),
      },
    );
    return {
      client,
      peers,
      onStatus,
      get paintFrame() {
        return paintFrame;
      },
    };
  }

  it.each([
    { platform: "ios", firstFrameAt: 8_500 },
    { platform: "android", firstFrameAt: 5_500 },
  ] as const)(
    "keeps a warming $platform route open while WebRTC retries ICE",
    async ({ platform, firstFrameAt }) => {
      const run = setup({ ...renewalOptions(), platform });
      await run.manager.start();
      run.ready();
      const selected = run.current();
      await vi.advanceTimersToNextTimerAsync();
      const replacement = run.onWarmRoute.mock.lastCall![0]!;

      const answer = { type: "answer", sdp: "answer-sdp" };
      vi.stubGlobal("fetch", async (url: string) =>
        Response.json(url.includes("/api?") ? { stream: { transport: "webrtc" } } : answer),
      );
      const standby = webRtcStandby(run, replacement, platform);
      const { client, onStatus, peers } = standby;
      try {
        client.start();
        run.manager.report(replacement, "input", true);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(peers[0]?.close).toHaveBeenCalledOnce();
        expect(run.close).not.toHaveBeenCalled();
        expect(onStatus).toHaveBeenLastCalledWith(
          "connecting",
          expect.stringContaining("Retrying"),
          "recovering",
        );
        expect(run.current()).toBe(selected);

        await vi.advanceTimersByTimeAsync(firstFrameAt - 2_000);
        expect(run.current()).toBe(selected);
        expect(peers[1]?.setRemoteDescription).toHaveBeenCalledWith(answer);
        peers[1]!.ontrack?.({ streams: [{}] });
        expect(standby.paintFrame).toBeDefined();
        standby.paintFrame!();
        expect(run.current()).toMatchObject({
          access: replacement,
          kind: "direct",
          phase: "connected",
        });
        expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-1");
      } finally {
        client.stop();
      }
    },
  );

  it.each(["a retryable 409 offer", "an AVCC-to-WebRTC switch"] as const)(
    "hands off a warming iOS route after %s",
    async (transition) => {
      const switchesFromAvcc = transition === "an AVCC-to-WebRTC switch";
      const run = renewingRoute();
      await run.manager.start();
      run.ready();
      const selected = run.current();
      await vi.advanceTimersToNextTimerAsync();
      const replacement = run.onWarmRoute.mock.lastCall![0]!;

      const answer = { type: "answer", sdp: "answer-sdp" };
      const offer = vi.fn(() => Response.json(answer));
      if (switchesFromAvcc) {
        vi.stubGlobal("VideoDecoder", vi.fn());
        vi.stubGlobal("EncodedVideoChunk", vi.fn());
      } else offer.mockReturnValueOnce(new Response(null, { status: 409 }));
      const fetch = vi.fn(async (url: string) => {
        if (url.includes("/stream.avcc")) {
          return Response.json(
            { error: "stream_transport_locked", transport: "webrtc" },
            { status: 409 },
          );
        }
        if (url.includes("/api?")) return Response.json({ stream: { transport: "webrtc" } });
        if (url.includes("/webrtc/offer")) return offer();
        return new Response(null, { status: 204 });
      });
      vi.stubGlobal("fetch", fetch);
      const standby = webRtcStandby(run, replacement, "ios", { initialIceState: "complete" });
      const { client, peers } = standby;
      run.onWarmRoute.mockImplementation((access) => {
        if (!access) client.stop();
      });

      try {
        client.start();
        run.manager.report(replacement, "input", true);
        await vi.advanceTimersByTimeAsync(0);
        expect(run.close).not.toHaveBeenCalled();
        expect(run.current()).toBe(selected);
        expect(offer).toHaveBeenCalledOnce();
        if (switchesFromAvcc) {
          expect(fetch).toHaveBeenCalledWith(
            expect.stringContaining("/stream.avcc?grant=grant-2"),
            expect.anything(),
          );
        } else {
          expect(peers[0]?.close).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(1_000);
          expect(offer).toHaveBeenCalledTimes(2);
          expect(run.close).not.toHaveBeenCalled();
        }

        const peer = peers.at(-1)!;
        expect(peer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith(answer);
        peer.ontrack?.({ streams: [{}] });
        expect(run.current()).toBe(selected);
        standby.paintFrame!();
        expect(run.current()).toMatchObject({
          access: replacement,
          kind: "direct",
          phase: "connected",
        });
        expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-1");
        expect(peer.close).not.toHaveBeenCalled();
      } finally {
        client.stop();
      }
    },
  );

  it("hands off to iOS MJPEG after slow renewal setup and WebRTC refusal", async () => {
    const renewedTicket = controlled<DeviceHubAccess>();
    const openedTunnel = controlled<typeof tunnel>();
    const run = setup({ ...renewalOptions(), renewProxyAccess: () => renewedTicket.promise });
    await run.manager.start();
    run.ready();
    const selected = run.current();
    run.open.mockReturnValueOnce(openedTunnel.promise);
    await vi.advanceTimersToNextTimerAsync();

    await vi.advanceTimersByTimeAsync(7_500);
    expect(run.open).toHaveBeenCalledOnce();
    renewedTicket.resolve({ ...proxy, query: { ...proxy.query, wsTicket: "renewed-ticket" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(run.open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(run.onWarmRoute).not.toHaveBeenCalled();
    openedTunnel.resolve({
      id: "tunnel-2",
      httpBase: "http://127.0.0.1:32124/api/device-hub",
    });
    await vi.advanceTimersByTimeAsync(0);
    const replacement = run.onWarmRoute.mock.lastCall![0]!;
    const serveSim = `${replacement.httpBase}/vendor/serve-sim`;

    const image = Object.assign(new EventTarget(), {
      src: "",
      naturalWidth: 0,
      naturalHeight: 0,
      removeAttribute: vi.fn(),
    });
    const settings = controlled<Response>();
    const fetch = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/api")) return settings.promise;
      return new Response(null, { status: path.endsWith("/webrtc/offer") ? 404 : 204 });
    });
    vi.stubGlobal("fetch", fetch);
    const { client, peers, onStatus } = webRtcStandby(run, replacement, "ios", {
      retryIceState: "gathering",
      image: image as unknown as HTMLImageElement,
    });
    run.onWarmRoute.mockImplementation((access) => {
      if (!access) client.stop();
    });

    try {
      client.start();
      run.manager.report(replacement, "input", true);
      // The settings probe takes 4s, then ICE waits 2s, retries after 1s, and waits another 4s.
      await vi.advanceTimersByTimeAsync(4_000);
      settings.resolve(Response.json({ stream: { transport: "http" } }));
      await vi.advanceTimersByTimeAsync(7_000);
      expect(peers).toHaveLength(2);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(`${serveSim}/helper/simulator/webrtc/offer?grant=grant-2`),
        expect.objectContaining({ method: "POST" }),
      );
      expect(onStatus).toHaveBeenLastCalledWith("connecting", undefined, "recovering");
      expect(image.src).toContain(`${serveSim}/helper/simulator/stream.mjpeg?grant=grant-2`);

      // Capture preparation and delivery take another 4.5s. The old route still owns input.
      await vi.advanceTimersByTimeAsync(4_500);
      expect(run.current()).toBe(selected);
      expect(run.close).not.toHaveBeenCalled();
      image.naturalWidth = 100;
      image.naturalHeight = 200;
      image.dispatchEvent(new Event("load"));

      expect(run.current()).toMatchObject({
        access: replacement,
        kind: "direct",
        phase: "connected",
      });
      expect(run.order.slice(-3)).toEqual([
        "retire",
        `route:${replacement.httpBase}`,
        "close:tunnel-1",
      ]);
      const remaining = grant.expiresAt - vi.getMockedSystemTime()!.getTime();
      expect(remaining).toBe(20_750);
      await vi.advanceTimersByTimeAsync(remaining);
      expect(run.current().access).toBe(replacement);
      expect(run.routes.map((route) => route.phase)).not.toContain("denied");
      expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-1");
    } finally {
      client.stop();
    }
  });

  it("hands off a 35-second iOS grant before expiry", async () => {
    const expiresAt = 35_000;
    const run = renewingRoute();
    run.fetch.mockResolvedValueOnce(Response.json({ ...grant, expiresAt }));
    await run.manager.start();
    run.ready();
    const selected = run.current();

    await vi.advanceTimersByTimeAsync(18_000);
    const replacement = run.onWarmRoute.mock.lastCall?.[0];
    expect(replacement).toMatchObject({ query: { grant: "grant-2" } });
    run.manager.report(replacement!, "input", true);
    expect(run.current()).toBe(selected);
    expect(run.close).not.toHaveBeenCalled();

    run.manager.report(replacement!, "video", true);
    expect(run.current()).toMatchObject({
      access: replacement,
      kind: "direct",
      phase: "connected",
    });
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);

    await vi.advanceTimersByTimeAsync(expiresAt - vi.getMockedSystemTime()!.getTime());
    expect(run.current().access).toBe(replacement);
    expect(run.refreshAccess).not.toHaveBeenCalled();
  });

  it("attempts short-grant renewal once when the replacement has the same expiry", async () => {
    const expiresAt = 10_000;
    const shortGrant = { ...grant, expiresAt };
    const run = setup({
      renew: true,
      fetch: async (url) =>
        String(url).includes("/direct-access")
          ? Response.json({ ...shortGrant, grant: "replacement-short-grant" })
          : Response.json({ owner: grant.owner, generation: grant.generation }),
    });
    run.fetch.mockResolvedValueOnce(Response.json(shortGrant));
    await run.manager.start();
    run.ready();
    const selected = run.current();
    run.fetch.mockClear();

    await vi.advanceTimersByTimeAsync(expiresAt - 1);
    expect(run.fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("/direct-access"),
      expect.anything(),
    );
    expect(run.onWarmRoute).not.toHaveBeenCalled();
    expect(run.open).toHaveBeenCalledOnce();
    expect(run.close).not.toHaveBeenCalled();
    expect(run.current()).toBe(selected);

    await vi.advanceTimersByTimeAsync(1);
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(run.close).toHaveBeenCalledExactlyOnceWith(tunnel.id);
    expect(run.refreshAccess).toHaveBeenCalledOnce();
  });

  it.each(["video", "input"] as const)(
    "keeps the selected route when renewed %s is the first channel ready",
    async (first) => {
      const run = renewingRoute();
      await run.manager.start();
      run.ready();
      const old = run.current().access!;
      await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
      expect(run.open).toHaveBeenCalledTimes(2);
      const replacement = run.onWarmRoute.mock.lastCall![0]!;
      expect(replacement.query.grant).toBe("grant-2");
      run.manager.report(replacement, first, true);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(run.current()).toMatchObject({ access: old, kind: "direct", phase: "connected" });
      expect(run.close).not.toHaveBeenCalled();

      run.manager.report(replacement, first === "video" ? "input" : "video", true);
      expect(run.current()).toMatchObject({
        access: replacement,
        kind: "direct",
        phase: "connected",
      });
      expect(run.order.slice(-3)).toEqual([
        "retire",
        `route:${replacement.httpBase}`,
        "close:tunnel-1",
      ]);
      run.manager.unauthorized(old);
      expect(run.current().access).toBe(replacement);
      await vi.advanceTimersByTimeAsync(grant.expiresAt - vi.getMockedSystemTime()!.getTime());
      expect(run.current().access).toBe(replacement);
      run.manager.stop();
      expect(run.close.mock.calls).toEqual([["tunnel-1"], ["tunnel-2"]]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["unauthorized", "input closed", "video disconnected"])(
    "cleans up the standby route after %s and keeps the active grant until expiry",
    async (failure) => {
      const run = renewingRoute();
      await run.manager.start();
      run.ready();
      const old = run.current().access!;
      await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
      const replacement = run.onWarmRoute.mock.lastCall![0]!;
      run.manager.report(replacement, "input", true);
      if (failure === "unauthorized") run.manager.unauthorized(replacement);
      else if (failure === "input closed")
        run.manager.report(replacement, "input", false, "closed");
      else
        run.manager.report(
          replacement,
          "video",
          false,
          "Device stream connection failed. Reconnecting…",
        );
      run.manager.report(replacement, "video", true);
      expect(run.onWarmRoute).toHaveBeenLastCalledWith(null);
      expect(run.close).toHaveBeenCalledExactlyOnceWith("tunnel-2");
      expect(run.current()).toMatchObject({ access: old, kind: "direct", phase: "connected" });
      expect(run.refreshAccess).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(grant.expiresAt - vi.getMockedSystemTime()!.getTime());
      expect(run.current()).toMatchObject({ access: null, phase: "denied" });
      expect(run.close.mock.calls).toEqual([["tunnel-2"], ["tunnel-1"]]);
      expect(run.refreshAccess).toHaveBeenCalledOnce();
    },
  );

  it("keeps an unready standby until the old grant expires and then closes both tunnels", async () => {
    const run = renewingRoute();
    await run.manager.start();
    run.ready();
    const selected = run.current();
    await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
    const replacement = run.onWarmRoute.mock.lastCall![0]!;
    run.manager.report(replacement, "input", true);
    run.manager.videoRecovering(replacement);

    await vi.advanceTimersByTimeAsync(grant.expiresAt - IOS_RENEWAL_INTERVAL_MS - 1);
    expect(run.current()).toBe(selected);
    expect(run.onWarmRoute).toHaveBeenCalledExactlyOnceWith(replacement);
    expect(run.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    run.manager.report(replacement, "video", true);
    expect(run.onWarmRoute).toHaveBeenLastCalledWith(null);
    expect(run.current()).toMatchObject({ access: null, phase: "denied" });
    expect(run.close.mock.calls).toEqual([["tunnel-2"], ["tunnel-1"]]);
    expect(run.refreshAccess).toHaveBeenCalledOnce();
  });

  it("retains current input when renewal cannot obtain a grant", async () => {
    const run = renewingRoute();
    await run.manager.start();
    run.ready();
    const old = run.current();
    run.fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
    expect(run.onWarmRoute).not.toHaveBeenCalled();
    expect(run.current()).toBe(old);
    expect(run.open).toHaveBeenCalledOnce();
    expect(run.close).not.toHaveBeenCalled();
  });

  it("mints access for every renewal beyond the initial five-minute ticket", async () => {
    const lifetimeMs = 300_000;
    const now = () => vi.getMockedSystemTime()!.getTime();
    const expiration = new Map([[proxy.query.wsTicket!, lifetimeMs]]);
    const usedTickets: string[] = [];
    let issued = 0;
    let opened = 0;
    const run = setup({
      renew: true,
      renewProxyAccess: async () => {
        const ticket = `renewed-${++issued}`;
        expiration.set(ticket, now() + lifetimeMs);
        return { ...proxy, query: { ...proxy.query, wsTicket: ticket } };
      },
      open: async () => ({ ...tunnel, id: `tunnel-${++opened}` }),
      fetch: async (url) => {
        const request = new URL(String(url));
        if (!request.pathname.endsWith("/direct-access")) {
          return Response.json({ owner: grant.owner, generation: grant.generation });
        }
        const ticket = request.searchParams.get("wsTicket")!;
        usedTickets.push(ticket);
        if ((expiration.get(ticket) ?? 0) <= now()) return new Response(null, { status: 401 });
        return Response.json({
          ...grant,
          grant: `grant-${opened + 1}`,
          expiresAt: now() + lifetimeMs,
        });
      },
    });
    await run.manager.start();
    run.ready();
    for (const generation of [2, 3, 4]) {
      const selected = run.current();
      await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
      expect(run.current()).toBe(selected);
      expect(run.close).toHaveBeenCalledTimes(generation - 2);
      expect(run.onWarmRoute).toHaveBeenCalledTimes(generation - 1);
      const standby = run.onWarmRoute.mock.lastCall![0]!;
      expect(standby.query.grant).toBe(`grant-${generation}`);
      run.manager.report(standby, "video", true);
      run.manager.report(standby, "input", true);
      expect(run.current()).toMatchObject({ access: standby, kind: "direct", phase: "connected" });
    }
    expect(usedTickets).toEqual(["vps-ticket", "renewed-1", "renewed-2", "renewed-3"]);
    expect(run.close.mock.calls).toEqual([["tunnel-1"], ["tunnel-2"], ["tunnel-3"]]);
    expect(run.refreshAccess).not.toHaveBeenCalled();
  });

  it("stops both streams and ignores standby callbacks after disposal", async () => {
    const run = renewingRoute();
    await run.manager.start();
    run.ready();
    await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
    const replacement = run.onWarmRoute.mock.lastCall![0]!;
    const count = run.routes.length;
    run.manager.stop();
    run.manager.report(replacement, "video", true);
    run.manager.report(replacement, "input", true);
    expect(run.routes).toHaveLength(count);
    expect(run.onWarmRoute).toHaveBeenLastCalledWith(null);
    expect(run.close.mock.calls).toEqual([["tunnel-2"], ["tunnel-1"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a pending standby probe and closes the opened tunnel on stop", async () => {
    const run = renewingRoute();
    await run.manager.start();
    run.ready();
    const probe = controlled<Response>();
    run.fetch
      .mockResolvedValueOnce(Response.json({ ...grant, expiresAt: 585_000 }))
      .mockImplementationOnce(() => probe.promise);
    await vi.advanceTimersByTimeAsync(IOS_RENEWAL_INTERVAL_MS);
    const signal = run.fetch.mock.lastCall![1]!.signal!;
    run.manager.stop();
    expect(signal.aborted).toBe(true);
    expect(run.close.mock.calls).toEqual([["tunnel-2"], ["tunnel-1"]]);
    probe.resolve(Response.json({ owner: grant.owner, generation: grant.generation }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.onWarmRoute).not.toHaveBeenCalled();
    expect(run.close).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
