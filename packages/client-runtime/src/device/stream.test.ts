import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createDeviceMediaRouteManager,
  type DeviceHubAccess,
  type DeviceMediaRoute,
} from "./hubAccess.ts";

import {
  createDeviceStreamClient,
  AvccDemuxer,
  avcCodecString,
  parseSemuPacket,
  scanAccessUnit,
} from "./stream.ts";

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

describe("AvccDemuxer", () => {
  it("reassembles envelopes split across reads", () => {
    const demuxer = new AvccDemuxer();
    const bytes = new Uint8Array([
      ...envelope(1, [1, 0x64, 0x00, 0x1f]),
      ...envelope(2, [9, 9, 9]),
      ...envelope(0x7f, [0]),
      ...envelope(3, [4]),
    ]);
    const first = demuxer.push(bytes.subarray(0, 7));
    const rest = demuxer.push(bytes.subarray(7));
    const chunks = [...first, ...rest];
    expect(chunks.map((chunk) => chunk.type)).toEqual(["description", "keyframe", "delta"]);
    expect(Array.from(chunks[0]!.payload)).toEqual([1, 0x64, 0x00, 0x1f]);
    expect(Array.from(chunks[1]!.payload)).toEqual([9, 9, 9]);
  });
});

describe("native device stream transport", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    platform: "ios" | "android",
    query: Record<string, string> = { wsTicket: "stream-ticket", hostId: "ssh-host" },
  ) {
    vi.useFakeTimers();
    vi.stubGlobal("VideoDecoder", vi.fn());
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
    let resolveOpened!: (socket: FakeSocket) => void;
    const waitForSocket = () =>
      new Promise<FakeSocket>((resolve) => {
        resolveOpened = resolve;
      });
    const opened = waitForSocket();
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        resolveOpened(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn(() => Promise.resolve(Response.json({})));
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "test device",
        preferMjpeg: platform === "ios",
        access: {
          httpBase: "https://environment.test/api/device-hub",
          wsBase: "wss://environment.test/api/device-hub",
          credentials: false,
          query,
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      events,
    );
    return { client, opened, waitForSocket, events, fetch };
  }

  it.each(["ios", "android"] as const)(
    "retries an opened %s socket before renewing a ticket rejected on the replacement",
    async (platform) => {
      const { client, opened, waitForSocket, events } = setup(platform);
      client.start();
      try {
        const socket = await opened;
        socket.onopen?.();
        socket.onclose?.({ code: 1006, reason: "" });
        expect(events.onUnauthorized).not.toHaveBeenCalled();

        const next = waitForSocket();
        await vi.advanceTimersByTimeAsync(1_000);
        const replacement = await next;
        expect(replacement.url).toBe(socket.url);
        replacement.onclose?.({ code: 1006, reason: "" });
        expect(events.onUnauthorized).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.stop();
      }
    },
  );

  it("reconnects silent simulator input without replaying input or restarting video", async () => {
    const { client, opened, waitForSocket, events, fetch } = setup("ios");
    client.start();
    try {
      const socket = await opened;
      socket.onopen?.();
      client.sendTouch("begin", 0.3, 0.7);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(socket.close).toHaveBeenCalledOnce();
      const next = waitForSocket();
      socket.onclose?.({ code: 1000, reason: "" });
      const requests = fetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      const replacement = await next;
      replacement.onopen?.();
      socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      expect(events.onInputConnected).not.toHaveBeenCalledWith(true);
      replacement.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      expect(events.onInputConnected).toHaveBeenLastCalledWith(true);
      expect(replacement.send).not.toHaveBeenCalled();
      // Only the replacement input socket's helper prime.
      expect(fetch.mock.calls.length).toBe(requests + 1);
    } finally {
      client.stop();
    }
  });

  it.each(["admitted", "unavailable"])("keeps an explicitly %s simulator socket", async (state) => {
    const { client, opened } = setup("ios");
    client.start();
    try {
      const socket = await opened;
      socket.onopen?.();
      const config = { width: 390, height: 844, orientation: "portrait", inputUnavailable: true };
      const data =
        state === "admitted"
          ? Uint8Array.of(0x83)
          : Uint8Array.of(0x82, ...new TextEncoder().encode(JSON.stringify(config)));
      socket.onmessage?.({ data: data.buffer });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      client.stop();
    }
  });

  it("renews an expired Android ticket when the HTTP upgrade is rejected instead of retrying it forever", async () => {
    const { client, opened, events } = setup("android");
    client.start();
    const socket = await opened;
    socket.onclose?.({ code: 1006, reason: "" });
    expect(events.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    client.stop();
  });

  it.each(["ios", "android"] as const)(
    "does not renew credentials or reconnect a stopped %s stream",
    async (platform) => {
      const { client, opened, events } = setup(platform);
      client.start();
      const socket = await opened;
      events.onInputConnected.mockClear();
      client.stop();
      socket.onclose?.({ code: 1006, reason: "" });
      expect(events.onUnauthorized).not.toHaveBeenCalled();
      expect(events.onInputConnected).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("iOS keypad protocol", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes keypad presses and releases as HID key packets", async () => {
    const packets: Uint8Array[] = [];
    let opened!: (socket: Socket) => void;
    const connected = new Promise<Socket>((resolve) => {
      opened = resolve;
    });
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      constructor() {
        opened(this);
      }
      send(packet: Uint8Array) {
        packets.push(packet);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("fetch", async () => new Response("frame"));
    const client = createDeviceStreamClient(
      {
        platform: "ios",
        deviceId: "keypad-device",
        preferMjpeg: true,
        access: {
          httpBase: "https://device.test",
          wsBase: "wss://device.test",
          credentials: false,
          query: {},
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      {
        onStatus() {},
        onScreen() {},
        onUnauthorized() {},
        onMjpegFallback() {},
        onInputConnected() {},
      },
    );
    try {
      client.start();
      const socket = await connected;
      socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const keys = [
        ["NumpadDivide", 0x54],
        ["NumpadMultiply", 0x55],
        ["NumpadSubtract", 0x56],
        ["NumpadAdd", 0x57],
        ["NumpadEnter", 0x58],
        ["Numpad1", 0x59],
        ["Numpad2", 0x5a],
        ["Numpad3", 0x5b],
        ["Numpad4", 0x5c],
        ["Numpad5", 0x5d],
        ["Numpad6", 0x5e],
        ["Numpad7", 0x5f],
        ["Numpad8", 0x60],
        ["Numpad9", 0x61],
        ["Numpad0", 0x62],
        ["NumpadDecimal", 0x63],
        ["NumpadEqual", 0x67],
        ["Digit1", 0x1e],
        ["Enter", 0x28],
      ] as const;
      for (const [code] of keys) {
        for (const phase of ["down", "up"] as const) {
          client.sendKey({ code } as KeyboardEvent, phase);
        }
      }
      const decoder = new TextDecoder();
      expect(
        packets.map((packet) => [packet[0], JSON.parse(decoder.decode(packet.subarray(1)))]),
      ).toEqual(
        keys.flatMap(([, usage]) => [
          [0x06, { type: "down", usage }],
          [0x06, { type: "up", usage }],
        ]),
      );
    } finally {
      client.stop();
    }
  });
});

describe("serve-emu frames", () => {
  it("strips the SEMU header and reads the keyframe flag and timestamp", () => {
    const buffer = new ArrayBuffer(16 + 3);
    const view = new DataView(buffer);
    view.setUint32(0, 0x53454d55);
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setBigUint64(8, 123456n);
    new Uint8Array(buffer).set([7, 8, 9], 16);
    const packet = parseSemuPacket(buffer);
    expect(packet.isKey).toBe(true);
    expect(packet.timestamp).toBe(123456);
    expect(Array.from(packet.data)).toEqual([7, 8, 9]);
  });

  it("finds the SPS and IDR NAL units in an Annex-B access unit", () => {
    const unit = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 1, 0x65, 0xaa]);
    const scanned = scanAccessUnit(unit);
    expect(scanned.isKey).toBe(true);
    expect(scanned.sps && avcCodecString(scanned.sps)).toBe("avc1.64001f");
    expect(scanAccessUnit(new Uint8Array([0, 0, 1, 0x41, 0x00])).isKey).toBe(false);
  });
});

class MjpegImage extends EventTarget {
  naturalWidth = 0;
  naturalHeight = 0;
  src = "";
  removeAttribute(name: string) {
    if (name === "src") {
      this.src = "";
      this.naturalWidth = 0;
      this.naturalHeight = 0;
    }
  }
}

function recoveryFixture(
  platform: "ios" | "android" = "ios",
  preferMjpeg = true,
  serveSimOnly = false,
  requireLiveReadiness = false,
) {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 1;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const decoders: Decoder[] = [];
  class Decoder {
    static isConfigSupported = vi.fn(async () => ({ supported: true }));
    static beforeConfigure = vi.fn<() => void>();
    state = "unconfigured";
    decodeQueueSize = 0;
    configure = vi.fn(() => {
      Decoder.beforeConfigure();
      this.state = "configured";
    });
    reset = vi.fn(() => {
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    });
    close() {
      this.state = "closed";
    }
    decode = vi.fn();
    readonly callbacks: { output: (frame: VideoFrame) => void; error: () => void };
    constructor(callbacks: { output: (frame: VideoFrame) => void; error: () => void }) {
      this.callbacks = callbacks;
      decoders.push(this);
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const signals: AbortSignal[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (url.includes("/api?")) return Promise.resolve(Response.json({}));
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response("prime"));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            signal.addEventListener("abort", () => body.error(new Error("aborted")), {
              once: true,
            });
          },
        }),
      ),
    );
  });
  vi.stubGlobal("fetch", fetch);
  const events = {
    onStatus: vi.fn(),
    onScreen: vi.fn(),
    onUnauthorized: vi.fn(),
    onMjpegFallback: vi.fn(),
    onInputConnected: vi.fn(),
    onVideoRecovering: vi.fn(),
  };
  const drawImage = vi.fn();
  const image = new MjpegImage();
  const client = createDeviceStreamClient(
    {
      platform,
      preferMjpeg,
      serveSimOnly,
      requireLiveReadiness,
      deviceId: "test-device",
      access: {
        httpBase: "https://test/api/device-hub",
        wsBase: "wss://test/api/device-hub",
        credentials: true,
        query: {},
      },
    },
    { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement,
    events,
  );
  client.setMjpegImage(image as unknown as HTMLImageElement);
  const imageReady = () => {
    image.naturalWidth = 400;
    image.naturalHeight = 800;
    image.dispatchEvent(new Event("load"));
  };
  const decodedFrame = (index = decoders.length - 1) => {
    const close = vi.fn();
    decoders[index]!.callbacks.output({
      displayWidth: 400,
      displayHeight: 800,
      close,
    } as unknown as VideoFrame);
    return close;
  };
  const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 1, 0x65]).buffer;
  return {
    client,
    events,
    image,
    imageReady,
    sockets,
    signals,
    fetch,
    videoBodies,
    decoders,
    Decoder,
    drawImage,
    decodedFrame,
    sps,
  };
}

describe("shared device stream readiness and recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps Android input live during overload and uses one frame deadline across decoder resets", async () => {
    const { client, sockets, decoders, decodedFrame, events, sps } = recoveryFixture("android");
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    socket.onopen?.();
    const keyframe = () => socket.onmessage?.({ data: sps });
    keyframe();
    await vi.advanceTimersByTimeAsync(0);
    keyframe();
    decodedFrame();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    decoders[0]!.decodeQueueSize = 100;
    keyframe();
    expect(decoders[0]!.state).toBe("closed");
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(events.onInputConnected).toHaveBeenCalledExactlyOnceWith(true);
    client.sendTouch("begin", 0.2, 0.4);
    expect(socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "touch", action: "down", x: 0.2, y: 0.4 }),
    );
    socket.onmessage?.({ data: JSON.stringify({ type: "video-session" }) });
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    await vi.advanceTimersByTimeAsync(5_000);
    keyframe();
    await vi.advanceTimersByTimeAsync(0);
    keyframe();
    decodedFrame();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.close).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);

    decoders[1]!.decodeQueueSize = 100;
    keyframe();
    await vi.advanceTimersByTimeAsync(14_999);
    socket.onmessage?.({ data: JSON.stringify({ type: "video-session" }) });
    expect(socket.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("No video"));
    client.stop();
  });

  it.each([true, false])(
    "keeps Android input until the recovery deadline after configure throws (recovers=%s)",
    async (recovers) => {
      const { client, sockets, decoders, Decoder, decodedFrame, events, sps } =
        recoveryFixture("android");
      try {
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        const socket = sockets[0]!;
        socket.onopen?.();
        const keyframe = () => socket.onmessage?.({ data: sps });
        keyframe();
        await vi.advanceTimersByTimeAsync(0);
        keyframe();
        decodedFrame();

        decoders[0]!.decodeQueueSize = 100;
        keyframe();
        await vi.advanceTimersByTimeAsync(10_000);
        Decoder.beforeConfigure.mockImplementationOnce(() => {
          throw new Error("Decoder exhausted");
        });
        keyframe();
        await vi.advanceTimersByTimeAsync(0);
        expect(decoders[1]!.configure).toHaveBeenCalledOnce();
        expect(socket.close).not.toHaveBeenCalled();
        expect(events.onInputConnected).toHaveBeenCalledExactlyOnceWith(true);
        client.sendTouch("begin", 0.2, 0.4);
        expect(socket.send).toHaveBeenLastCalledWith(
          JSON.stringify({ type: "touch", action: "down", x: 0.2, y: 0.4 }),
        );

        if (recovers) {
          keyframe();
          await vi.advanceTimersByTimeAsync(0);
          keyframe();
          decodedFrame();
          expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
        }
        await vi.advanceTimersByTimeAsync(4_999);
        expect(socket.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        if (recovers) expect(socket.close).not.toHaveBeenCalled();
        else {
          expect(socket.close).toHaveBeenCalledOnce();
          expect(events.onStatus).toHaveBeenLastCalledWith(
            "error",
            expect.stringContaining("No video"),
          );
        }
      } finally {
        client.stop();
      }
    },
  );

  it.each(["unsupported", "rejected"] as const)(
    "keeps Android input until the frame deadline when the rebuild codec probe is %s",
    async (probe) => {
      const { client, sockets, decoders, Decoder, decodedFrame, events, sps } =
        recoveryFixture("android");
      try {
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        const socket = sockets[0]!;
        socket.onopen?.();
        const keyframe = () => socket.onmessage?.({ data: sps });
        keyframe();
        await vi.advanceTimersByTimeAsync(0);
        keyframe();
        decodedFrame();

        decoders[0]!.decodeQueueSize = 100;
        keyframe();
        await vi.advanceTimersByTimeAsync(10_000);
        if (probe === "unsupported")
          Decoder.isConfigSupported.mockResolvedValueOnce({ supported: false });
        else Decoder.isConfigSupported.mockRejectedValueOnce(new Error("Codec probe failed"));
        keyframe();
        await vi.advanceTimersByTimeAsync(0);

        expect(Decoder.isConfigSupported).toHaveBeenCalledTimes(2);
        expect(socket.close).not.toHaveBeenCalled();
        expect(events.onInputConnected).toHaveBeenCalledExactlyOnceWith(true);
        client.sendTouch("begin", 0.2, 0.4);
        expect(socket.send).toHaveBeenLastCalledWith(
          JSON.stringify({ type: "touch", action: "down", x: 0.2, y: 0.4 }),
        );
        await vi.advanceTimersByTimeAsync(4_999);
        expect(socket.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(socket.close).toHaveBeenCalledOnce();
        expect(events.onStatus).toHaveBeenLastCalledWith(
          "error",
          expect.stringContaining("No video"),
        );
      } finally {
        client.stop();
      }
    },
  );

  it.each([
    { recovery: "overload", outcome: "frame" },
    { recovery: "overload", outcome: "deadline" },
    { recovery: "overload", outcome: "disconnect" },
    { recovery: "video-session", outcome: "frame" },
  ] as const)(
    "keeps the direct Android socket after $recovery during startup until $outcome",
    async ({ recovery, outcome }) => {
      const { client, sockets, decoders, Decoder, drawImage, decodedFrame, events, sps } =
        recoveryFixture("android");
      vi.setSystemTime(0);
      const now = () => vi.getMockedSystemTime()!.getTime();
      const proxy: DeviceHubAccess = {
        httpBase: "https://environment.test/api/device-hub",
        wsBase: "wss://environment.test/api/device-hub",
        query: {},
        credentials: true,
      };
      const identity = { owner: "owner", generation: "generation" };
      const closeTunnel = vi.fn(async () => {});
      const fetchRoute = vi.fn(async (url: RequestInfo | URL) =>
        Response.json(
          String(url).includes("/direct-access")
            ? {
                ...identity,
                target: "mini",
                gatewayPort: 12001,
                grant: "test-grant",
                expiresAt: now() + 300_000,
              }
            : identity,
        ),
      );
      const onRoute = vi.fn<(route: DeviceMediaRoute) => void>();
      const manager = createDeviceMediaRouteManager({
        proxy,
        platform: "android",
        hostId: "mini",
        deviceId: "test-device",
        clientOrigin: "https://viewer.test",
        bridge: {
          openDeviceMediaTunnel: async () => ({
            id: "direct-tunnel",
            httpBase: "https://test/api/device-hub",
          }),
          closeDeviceMediaTunnel: closeTunnel,
        },
        fetch: fetchRoute,
        retire: client.stop,
        onRoute,
        refreshAccess: vi.fn(),
        now,
      });
      try {
        await manager.start();
        const active = onRoute.mock.lastCall![0];
        expect(active).toMatchObject({ kind: "direct", phase: "connecting" });
        expect(fetchRoute.mock.lastCall![0]).toContain("/readyz?");
        const access = active.access!;
        events.onStatus.mockImplementation((status, detail) =>
          manager.report(access, "video", status === "streaming", detail),
        );
        events.onInputConnected.mockImplementation((connected, detail) =>
          manager.report(access, "input", connected, detail),
        );
        events.onVideoRecovering.mockImplementation(() => manager.videoRecovering(access));
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        const socket = sockets[0]!;
        socket.onopen?.();
        const keyframe = () => socket.onmessage?.({ data: sps });
        if (recovery === "video-session") {
          const probe = Promise.withResolvers<{ supported: boolean }>();
          Decoder.isConfigSupported.mockReturnValueOnce(probe.promise);
          keyframe();
          expect(Decoder.isConfigSupported).toHaveBeenCalledOnce();
          expect(decoders).toHaveLength(0);
          socket.onmessage?.({ data: JSON.stringify({ type: "video-session" }) });
          probe.resolve({ supported: true });
          await vi.advanceTimersByTimeAsync(0);
          expect(decoders).toHaveLength(0);
        } else {
          keyframe();
          await vi.advanceTimersByTimeAsync(0);
          decoders[0]!.decodeQueueSize = 100;
          keyframe();
          expect(decoders[0]!.state).toBe("closed");
        }
        expect(drawImage).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(6_001);
        expect(onRoute).toHaveBeenLastCalledWith(active);
        expect(socket.close).not.toHaveBeenCalled();
        expect(closeTunnel).not.toHaveBeenCalled();
        client.sendTouch("begin", 0.2, 0.4);
        expect(socket.send).toHaveBeenLastCalledWith(
          JSON.stringify({ type: "touch", action: "down", x: 0.2, y: 0.4 }),
        );

        if (outcome === "disconnect") {
          socket.onclose?.({ code: 1013, reason: "network lost" });
          await vi.advanceTimersByTimeAsync(0);
        } else {
          await vi.advanceTimersByTimeAsync(8_998);
          expect(onRoute).toHaveBeenLastCalledWith(active);
          if (outcome === "frame") {
            keyframe();
            await vi.advanceTimersByTimeAsync(0);
            keyframe();
            decodedFrame();
          }
          await vi.advanceTimersByTimeAsync(1);
        }
        if (outcome === "frame") {
          expect(drawImage).toHaveBeenCalledOnce();
          expect(onRoute).toHaveBeenLastCalledWith({ ...active, phase: "connected" });
          expect(closeTunnel).not.toHaveBeenCalled();
          expect(socket.close).not.toHaveBeenCalled();
        } else {
          expect(onRoute.mock.lastCall![0]).toMatchObject({ access: proxy, kind: "proxy" });
          expect(closeTunnel).toHaveBeenCalledExactlyOnceWith("direct-tunnel");
        }
      } finally {
        manager.stop();
      }
    },
  );

  const standbyScenarios = [
    "unavailable input",
    "live frame arrives last",
    "input config arrives last",
    "input config arrives during decoder recovery",
    "input is admitted after the MJPEG image clears",
    "input socket starts closing before the live frame",
  ] as const;

  it.each(standbyScenarios)(
    "keeps the selected iOS route until the standby has live video and valid input when %s",
    async (scenario) => {
      const useMjpeg = scenario === "input is admitted after the MJPEG image clears";
      const {
        client,
        drawImage,
        events,
        sockets,
        videoBodies,
        decoders,
        decodedFrame,
        image,
        imageReady,
      } = recoveryFixture("ios", useMjpeg, false, true);
      vi.setSystemTime(0);
      const now = () => vi.getMockedSystemTime()!.getTime();
      vi.stubGlobal("createImageBitmap", async () => ({
        width: 400,
        height: 800,
        close: () => {},
      }));
      const proxy: DeviceHubAccess = {
        httpBase: "https://test/api/device-hub",
        wsBase: "wss://test/api/device-hub",
        query: {},
        credentials: true,
      };
      const routes: DeviceMediaRoute[] = [];
      const retire = vi.fn();
      const close = vi.fn(async () => {});
      let opened = 0;
      const identity = { owner: "owner", generation: "generation" };
      const manager = createDeviceMediaRouteManager({
        proxy,
        platform: "ios",
        hostId: "mini",
        deviceId: "test-device",
        clientOrigin: "https://viewer.test",
        bridge: {
          openDeviceMediaTunnel: async () => ({ id: String(++opened), httpBase: proxy.httpBase }),
          closeDeviceMediaTunnel: close,
        },
        fetch: async (url) =>
          Response.json(
            String(url).includes("/direct-access")
              ? {
                  ...identity,
                  grant: String(opened + 1),
                  target: "mini",
                  gatewayPort: 12001,
                  expiresAt: now() + 300_000,
                }
              : identity,
          ),
        retire,
        onRoute: (route) => routes.push(route),
        onWarmRoute: (access) => {
          if (!access) return client.stop();
          events.onStatus.mockImplementation((status, detail) =>
            manager.report(access, "video", status === "streaming", detail, () =>
              client.isVideoReady(),
            ),
          );
          events.onInputConnected.mockImplementation((connected, detail) =>
            manager.report(access, "input", connected, detail, client.isInputReady),
          );
          events.onVideoRecovering.mockImplementation(() => manager.videoRecovering(access));
          client.start();
        },
        refreshAccess: vi.fn(),
        now,
      });
      try {
        await manager.start();
        const active = routes.at(-1)!.access!;
        manager.report(active, "video", true);
        manager.report(active, "input", true);
        retire.mockClear();
        await vi.advanceTimersToNextTimerAsync();
        const expected = { access: active, phase: "connected" };
        const configure = (inputUnavailable: boolean) =>
          sockets[0]!.onmessage?.({
            data: new Uint8Array([
              0x82,
              ...new TextEncoder().encode(
                JSON.stringify({
                  width: 400,
                  height: 800,
                  orientation: "portrait",
                  inputUnavailable,
                }),
              ),
            ]).buffer,
          });
        if (useMjpeg) {
          const socket = sockets[0]!;
          configure(false);
          imageReady();
          expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
          expect(routes.at(-1)).toMatchObject(expected);
          expect(image.src).toContain("/stream.mjpeg");
          expect(socket.close).not.toHaveBeenCalled();

          image.naturalWidth = 0;
          image.naturalHeight = 0;
          socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
          expect(events.onInputConnected).toHaveBeenLastCalledWith(true);
          expect(routes.at(-1)).toMatchObject(expected);
          expect(close).toHaveBeenCalledExactlyOnceWith("2");
          expect(socket.close).toHaveBeenCalledOnce();
          expect(image.src).toBe("");
          expect(retire).not.toHaveBeenCalled();
          return;
        }
        videoBodies[0]!.enqueue(new Uint8Array(envelope(4, [1])));
        await vi.advanceTimersByTimeAsync(0);
        expect(drawImage).toHaveBeenCalledOnce();
        sockets[0]!.onmessage?.({ data: Uint8Array.of(0x83).buffer });
        expect(routes.at(-1)).toMatchObject(expected);
        expect(retire).not.toHaveBeenCalled();

        const liveFrame = async (request = 0) => {
          const body = videoBodies[request]!;
          body.enqueue(new Uint8Array(envelope(1, [1, 0x64, 0, 0x1f])));
          body.enqueue(new Uint8Array(envelope(2, [1])));
          await vi.advanceTimersByTimeAsync(0);
          expect(decoders.at(-1)!.decode).toHaveBeenCalledOnce();
          decodedFrame();
        };
        if (scenario === "input socket starts closing before the live frame") {
          configure(false);
          expect(events.onInputConnected).toHaveBeenLastCalledWith(true, undefined);
          expect(routes.at(-1)).toMatchObject(expected);
          const socket = sockets[0]!;
          socket.readyState = WebSocket.CLOSING;
          await liveFrame();
          expect(routes.at(-1)).toMatchObject(expected);
          expect(close).toHaveBeenCalledExactlyOnceWith("2");
          expect(socket.close).toHaveBeenCalledOnce();
          expect(decoders[0]!.state).toBe("closed");
          expect(retire).not.toHaveBeenCalled();
          return;
        }
        if (scenario === "unavailable input") {
          configure(true);
          expect(routes.at(-1)).toMatchObject(expected);
          expect(close).toHaveBeenCalledExactlyOnceWith("2");
          expect(retire).not.toHaveBeenCalled();
          return;
        }
        if (scenario === "live frame arrives last") {
          configure(false);
          expect(routes.at(-1)).toMatchObject(expected);
          await liveFrame();
        } else {
          await liveFrame();
          expect(routes.at(-1)).toMatchObject(expected);
          if (scenario === "input config arrives during decoder recovery") {
            decoders[0]!.decodeQueueSize = 100;
            videoBodies[0]!.enqueue(new Uint8Array(envelope(2, [1])));
            await vi.advanceTimersByTimeAsync(0);
            expect(decoders[0]!.state).toBe("closed");
          }
          configure(false);
          if (scenario === "input config arrives during decoder recovery") {
            expect(routes.at(-1)).toMatchObject(expected);
            expect(close).not.toHaveBeenCalled();
            expect(retire).not.toHaveBeenCalled();
            await liveFrame(1);
          }
        }
        expect(routes.at(-1)).toMatchObject({
          phase: "connected",
          access: { query: { grant: "2" } },
        });
        expect(close).toHaveBeenCalledExactlyOnceWith("1");
        expect(retire).toHaveBeenCalledOnce();
      } finally {
        manager.stop();
        client.stop();
      }
    },
  );

  it.each([
    ["landscape-left", ["portrait", "landscape_left", "portrait_upside_down", "landscape_right"]],
    ["landscape-right", ["portrait_upside_down", "landscape_right", "portrait", "landscape_left"]],
  ] as const)("rotates from native %s in interface order", async (native, expected) => {
    const { client, sockets, events } = recoveryFixture("ios", false, true);
    try {
      client.start();
      const socket = sockets[0]!;
      socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const update = (physicalOrientation: string) =>
        socket.onmessage?.({
          data: new Uint8Array([
            0x82,
            ...new TextEncoder().encode(
              JSON.stringify({
                width: 400,
                height: 800,
                orientation: "portrait",
                screenOrientation: "portrait",
                supportsHingeAngle: true,
                observedDeviceState: { hingeAngle: 90, physicalOrientation, tableMode: false },
              }),
            ),
          ]).buffer,
        });
      update(native);
      if (native === "landscape-left") {
        expect(events.onScreen).toHaveBeenLastCalledWith(
          expect.objectContaining({ hingePose: "laptop" }),
        );
      }
      for (const observation of expected) {
        client.rotate();
        const physical = {
          portrait: "portrait",
          portrait_upside_down: "pud",
          landscape_left: "landscape-right",
          landscape_right: "landscape-left",
        }[observation];
        update(physical);
      }
      expect(
        socket.send.mock.calls.map(([payload]) => {
          const bytes = payload as Uint8Array;
          return JSON.parse(new TextDecoder().decode(bytes.subarray(1))).orientation;
        }),
      ).toEqual(expected);
    } finally {
      client.stop();
    }
  });

  it("streams and drives a serve-sim-only Android device over serve-sim's AVCC and input socket", async () => {
    const { client, events, fetch, sockets, videoBodies, decoders } = recoveryFixture(
      "android",
      false,
      true,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    // No MJPEG priming: Simlock serves only the AVCC stream and the input socket.
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-sim/helper/test-device/stream.avcc",
    ]);
    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-sim/helper/ws?device=test-device",
    ]);
    // Simlock adds meta (5), keep-alive (6), and lease-end (7) frames to serve-sim's envelopes.
    videoBodies[0]!.enqueue(
      new Uint8Array([
        ...envelope(5, [0x7b, 0x7d]),
        ...envelope(1, [1, 0x64, 0, 0x1f]),
        ...envelope(6, []),
        ...envelope(2, [2]),
        ...envelope(7, [0x7b, 0x7d]),
      ]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(decoders[0]!.decode).toHaveBeenCalledOnce();

    const input = sockets[0]!;
    input.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    input.onmessage?.({
      data: new Uint8Array([
        0x82,
        ...new TextEncoder().encode('{"width":1080,"height":2400,"orientation":"portrait"}'),
      ]).buffer,
    });
    expect(events.onInputConnected).toHaveBeenLastCalledWith(true, undefined);
    client.sendTouch("begin", 0.25, 0.5);
    client.pressButton("back");
    const sent = input.send.mock.calls.map(([payload]) => {
      const bytes = payload as Uint8Array;
      return [bytes[0], JSON.parse(new TextDecoder().decode(bytes.subarray(1)))];
    });
    expect(sent).toEqual([
      [0x03, { type: "begin", x: 0.25, y: 0.5 }],
      [0x04, { button: "back" }],
    ]);
    client.stop();
  });
});

describe("WebRTC device streams", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    platform: "ios" | "android" = "android",
    stream: unknown = { transport: "webrtc" },
    initialIceGatheringState: RTCIceGatheringState = "complete",
    useWebCodecs = false,
  ) {
    vi.useFakeTimers();
    if (useWebCodecs) {
      vi.stubGlobal("VideoDecoder", vi.fn());
      vi.stubGlobal("EncodedVideoChunk", vi.fn());
    } else {
      // Without WebCodecs, iOS starts with WebRTC, as on a plain-HTTP origin.
      expect("VideoDecoder" in globalThis).toBe(false);
    }
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    const videos: Video[] = [];
    class Video {
      muted = false;
      playsInline = false;
      style = { cssText: "" };
      srcObject: unknown = null;
      videoWidth = 400;
      videoHeight = 800;
      setAttribute = vi.fn();
      remove = vi.fn();
      play = vi.fn(async () => {});
      callback: (() => void) | null = null;
      requestVideoFrameCallback(callback: () => void) {
        this.callback = callback;
        return 0;
      }
      constructor() {
        videos.push(this);
      }
    }
    const peers: Peer[] = [];
    class Peer extends EventTarget {
      iceGatheringState = initialIceGatheringState;
      connectionState = "connected";
      localDescription = { type: "offer", sdp: "offer-sdp" };
      ontrack: ((event: { streams: unknown[]; track: unknown }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      close = vi.fn();
      createOffer = vi.fn(async () => this.localDescription);
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      readonly config: unknown;
      constructor(config: unknown) {
        super();
        this.config = config;
        peers.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [] }) });
    vi.stubGlobal("document", { createElement: () => new Video(), body: { append: vi.fn() } });
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      Promise.resolve(
        url.includes("/api?")
          ? Response.json({ serial: "emulator-5554", stream })
          : Response.json({ type: "answer", sdp: "answer-sdp" }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onCanvasVideo: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const present = vi.fn(() => true);
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "session-1",
        access: {
          httpBase: "https://test/api/device-hub",
          wsBase: "wss://test/api/device-hub",
          credentials: true,
          query: { hostId: "eas" },
        },
      },
      { present },
      events,
    );
    const image = new MjpegImage();
    client.setMjpegImage(image as unknown as HTMLImageElement);
    return { client, events, fetch, peers, videos, sockets, present, image };
  }

  const serveSim = "https://test/api/device-hub/vendor/serve-sim";
  const mjpegUrl = `${serveSim}/helper/session-1/stream.mjpeg?hostId=eas`;

  it("streams over WebRTC when serve-emu advertises it, with input that reconnects on its own", async () => {
    const { client, events, fetch, peers, videos, sockets, present } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-emu/api?device=session-1&hostId=eas",
      "https://test/api/device-hub/vendor/serve-emu/webrtc/offer?device=session-1&hostId=eas",
    ]);
    expect(peers[0]?.setRemoteDescription).toHaveBeenCalledWith({
      type: "answer",
      sdp: "answer-sdp",
    });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-emu/ws?device=session-1&video=0&hostId=eas",
    ]);
    sockets[0]!.onopen?.();
    client.pressButton("back");
    expect(sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "back" }));
    events.onStatus.mockClear();
    sockets[0]!.onclose?.({ code: 1001, reason: "going away" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets[1]?.url).toContain("video=0");
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).not.toHaveBeenCalled();
    expect(events.onStatus).not.toHaveBeenCalled();
    client.stop();
  });

  it("streams an iOS simulator over WebRTC instead of MJPEG when WebCodecs is missing", async () => {
    // T3 Code's own device hub reports "http" and still answers WebRTC offers.
    const iceServers = [{ urls: "turn:turn.test:3478", username: "u", credential: "c" }];
    const { client, events, fetch, peers, videos, present, image } = setup("ios", {
      transport: "http",
      h264Fps: 60,
      iceServers,
      iceTransportPolicy: "relay",
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      // The input socket primes serve-sim's capture with one aborted MJPEG request.
      mjpegUrl,
      `${serveSim}/api?device=session-1&hostId=eas`,
      `${serveSim}/helper/session-1/webrtc/offer?hostId=eas`,
    ]);
    expect(peers[0]?.config).toEqual({ iceServers, iceTransportPolicy: "relay" });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    expect(image.src).toBe("");
    client.stop();
  });

  it("streams iOS WebRTC after an ICE retry and slow capture preparation", async () => {
    const stream = { transport: "http" };
    const { client, events, fetch, peers, videos, present, image } = setup(
      "ios",
      stream,
      "gathering",
    );
    const offerUrl = `${serveSim}/helper/session-1/webrtc/offer?hostId=eas`;
    const capturePreparation = Promise.withResolvers<Response>();
    fetch.mockImplementation((url) =>
      url === offerUrl ? capturePreparation.promise : Promise.resolve(Response.json({ stream })),
    );

    try {
      client.start();
      // ICE times out at 2s and retries at 3s. The second peer finishes gathering at 4.5s.
      await vi.advanceTimersByTimeAsync(4_500);
      expect(peers).toHaveLength(2);
      expect(peers[0]?.close).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalledWith(offerUrl, expect.anything());
      const retryPeer = peers[1]!;
      retryPeer.iceGatheringState = "complete";
      retryPeer.dispatchEvent(new Event("icegatheringstatechange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledWith(offerUrl, expect.objectContaining({ method: "POST" }));

      // The server answers after a 4s capture preparation PATCH, at 8.5s.
      await vi.advanceTimersByTimeAsync(4_000);
      const answer = { type: "answer", sdp: "answer-sdp" };
      capturePreparation.resolve(Response.json(answer));
      await vi.advanceTimersByTimeAsync(500);
      expect(events.onMjpegFallback).not.toHaveBeenCalled();
      expect(retryPeer.setRemoteDescription).toHaveBeenCalledWith(answer);
      retryPeer.ontrack?.({ streams: [{}], track: {} });
      videos[1]?.callback?.();
      expect(present).toHaveBeenCalledWith(videos[1], 400, 800);

      await vi.advanceTimersByTimeAsync(6_000);
      expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
      expect(image.src).toBe("");
    } finally {
      client.stop();
    }
  });

  it("drops to MJPEG at once when serve-sim refuses the iOS WebRTC offer", async () => {
    const { client, events, fetch, peers, image } = setup("ios", null);
    fetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes("/webrtc/offer")
          ? new Response(null, { status: 404 })
          : Response.json({ serial: "sim" }),
      ),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).toHaveBeenCalled();
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    client.stop();
  });

  it.each(["while checking settings", "in the switch status callback"] as const)(
    "allocates no peer or video when an AVCC stream stops %s",
    async (timing) => {
      const { client, events, fetch, peers, videos, sockets } = setup(
        "ios",
        undefined,
        "complete",
        true,
      );
      const settings = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (url) => {
        if (url.includes("/api?")) return settings.promise;
        if (url.includes("/stream.avcc")) {
          return Response.json(
            { error: "stream_transport_locked", transport: "webrtc" },
            { status: 409 },
          );
        }
        return new Response(null, { status: 204 });
      });
      try {
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining("/api?device=session-1"),
          expect.anything(),
        );
        if (timing === "while checking settings") client.stop();
        else events.onStatus.mockImplementation(() => client.stop());

        settings.resolve(Response.json({ stream: { transport: "webrtc" } }));
        await vi.advanceTimersByTimeAsync(0);
        expect(sockets[0]?.close).toHaveBeenCalledOnce();
        expect(peers).toHaveLength(0);
        expect(videos).toHaveLength(0);
      } finally {
        client.stop();
      }
    },
  );

  it("aborts an in-flight iOS WebRTC offer before sending close at trial expiry", async () => {
    const { client, events, fetch, peers } = setup("ios", { transport: "http" });
    const pending = Promise.withResolvers<Response>();
    let offerSignal: AbortSignal | null | undefined;
    let abortedAtClose: boolean | undefined;
    fetch.mockImplementation((url, init) => {
      if (url.includes("/webrtc/offer")) {
        offerSignal = init?.signal;
        return pending.promise;
      }
      if (url.includes("/webrtc/close")) abortedAtClose = offerSignal?.aborted;
      return Promise.resolve(Response.json({ stream: { transport: "http" } }));
    });
    try {
      client.start();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(offerSignal?.aborted).toBe(false);
      expect(events.onMjpegFallback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(abortedAtClose).toBe(true);
      expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);

      pending.resolve(Response.json({ type: "answer", sdp: "late-answer" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(peers[0]?.setRemoteDescription).not.toHaveBeenCalled();
    } finally {
      client.stop();
    }
  });

  it("falls back to MJPEG once when an iOS WebRTC attempt shows no video", async () => {
    const stream = { transport: "http" };
    const { client, events, peers, image } = setup("ios", stream);
    const imageReady = () => {
      image.naturalWidth = 400;
      image.naturalHeight = 800;
      image.dispatchEvent(new Event("load"));
    };
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    expect(peers.every((peer) => peer.close.mock.calls.length > 0)).toBe(true);
    imageReady();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    const attempts = peers.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peers).toHaveLength(attempts);
    expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());

    // A refused MJPEG image switches to WebRTC, which then fails instead of bouncing back.
    stream.transport = "webrtc";
    image.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(peers).toHaveLength(attempts + 1);
    expect(events.onMjpegFallback).toHaveBeenCalledOnce();
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
    client.stop();
  });
});
