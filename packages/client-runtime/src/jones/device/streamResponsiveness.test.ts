import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDeviceStreamClient } from "../../device/stream.ts";

const DESCRIPTION = 1;
const KEYFRAME = 2;
const DELTA = 3;
const SEED = 4;

const envelope = (tag: number, payload: number[] = [0]) => [
  0,
  0,
  0,
  1 + payload.length,
  tag,
  ...payload,
];

function setup(platform: "ios" | "android" = "ios") {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const decoders: Decoder[] = [];
  class Decoder {
    static isConfigSupported = async () => ({ supported: true });
    state = "unconfigured";
    decodeQueueSize = 0;
    decode = vi.fn();
    readonly output: (frame: VideoFrame) => void;
    constructor(callbacks: VideoDecoderInit) {
      this.output = callbacks.output;
      decoders.push(this);
    }
    configure() {
      this.state = "configured";
    }
    close() {
      this.state = "closed";
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  const bitmap = { width: 1, height: 1, close: vi.fn() };
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => bitmap),
  );
  const videos: ReadableStreamDefaultController<Uint8Array>[] = [];
  let videoStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/api?")) return Response.json({});
      if (!url.includes("stream.avcc")) return new Response("prime");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videos.push(body);
            init.signal!.addEventListener("abort", () => body.error(init.signal!.reason), {
              once: true,
            });
          },
        }),
        { status: videoStatus },
      );
    }),
  );
  const onStatus = vi.fn();
  const present = vi.fn((_source: unknown) => true);
  const client = createDeviceStreamClient(
    {
      platform,
      deviceId: "phone",
      access: { httpBase: "https://test", wsBase: "wss://test", credentials: false, query: {} },
    },
    { present },
    {
      onStatus,
      onScreen() {},
      onUnauthorized() {},
      onMjpegFallback() {},
      onInputConnected() {},
    },
  );
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const paint = () =>
    decoders.at(-1)!.output({
      displayWidth: 400,
      displayHeight: 800,
      close() {},
    } as unknown as VideoFrame);
  const receive = (...tags: number[]) => {
    videos
      .at(-1)!
      .enqueue(
        new Uint8Array(
          tags.flatMap((tag) => envelope(tag, tag === DESCRIPTION ? [1, 0x64, 0, 0x1f] : [0])),
        ),
      );
    return settle();
  };
  /** The next frame finds more decodes pending than the client allows. */
  const overload = async () => {
    decoders.at(-1)!.decodeQueueSize = 9;
    await receive(DELTA);
  };
  return {
    client,
    sockets,
    decoders,
    videos,
    onStatus,
    present,
    bitmap,
    settle,
    paint,
    receive,
    overload,
    refuseVideo: () => {
      videoStatus = 503;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("video decoder overload", () => {
  async function streaming() {
    const run = setup();
    run.client.start();
    await run.settle();
    await run.receive(DESCRIPTION, KEYFRAME);
    run.paint();
    expect(run.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    run.onStatus.mockClear();
    return run;
  }

  it("reopens the video at once and never reports a lost connection", async () => {
    const run = await streaming();
    await run.overload();
    await run.settle();
    expect(run.videos).toHaveLength(2);
    await run.receive(DESCRIPTION, KEYFRAME);
    expect(run.decoders).toHaveLength(2);
    expect(run.decoders[1]!.decode).toHaveBeenCalledOnce();
    run.paint();
    expect(run.present).toHaveBeenCalledTimes(2);
    // A direct route gives up its tunnel when the video reports anything but "streaming".
    expect(run.onStatus.mock.calls.filter(([status]) => status !== "streaming")).toEqual([]);
    run.client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers Android video on the input socket without reporting a disconnect", async () => {
    const run = setup("android");
    run.client.start();
    await run.settle();
    const socket = run.sockets[0]!;
    socket.onopen!();
    const key = () =>
      socket.onmessage!({
        data: Uint8Array.of(0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 1, 0x65, 1).buffer,
      });
    const delta = () => socket.onmessage!({ data: Uint8Array.of(0, 0, 1, 0x41, 1).buffer });
    key();
    await run.settle();
    key();
    run.paint();
    run.onStatus.mockClear();
    socket.send.mockClear();
    run.decoders[0]!.decodeQueueSize = 9;
    delta();
    await run.settle();
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "reset-video", ack: false }));
    key();
    await run.settle();
    key();
    expect(run.decoders[1]!.decode).toHaveBeenCalled();
    run.paint();
    expect(run.present).toHaveBeenCalledTimes(2);
    expect(run.onStatus.mock.calls.filter(([status]) => status !== "streaming")).toEqual([]);
    expect(run.sockets).toHaveLength(1);
    socket.send.mockClear();
    run.decoders[1]!.decodeQueueSize = 9;
    delta();
    delta();
    await vi.advanceTimersByTimeAsync(999);
    expect(socket.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.send).toHaveBeenCalledOnce();
    socket.onclose!({ code: 1006, reason: "offline" });
    expect(run.onStatus).toHaveBeenLastCalledWith("connecting", "offline");
    run.client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the last frame instead of painting an older seed image over it", async () => {
    const run = await streaming();
    await run.overload();
    await vi.advanceTimersByTimeAsync(1_000);
    await run.receive(SEED);
    expect(run.present).not.toHaveBeenCalledWith(run.bitmap, 1, 1);
    run.client.stop();
  });

  it("opens at most one video request a second while the overload lasts", async () => {
    const run = await streaming();
    const again = async () => {
      await run.receive(DESCRIPTION, KEYFRAME);
      run.paint();
      await run.overload();
      await run.settle();
    };
    await run.overload();
    await run.settle();
    expect(run.videos).toHaveLength(2);
    await again();
    expect(run.videos).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(run.videos).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.videos).toHaveLength(3);
    await again();
    await vi.advanceTimersByTimeAsync(999);
    expect(run.videos).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.videos).toHaveLength(4);
    // Once the decoder has kept up for a second, the next overload recovers at once again.
    await run.receive(DESCRIPTION, KEYFRAME);
    run.paint();
    await vi.advanceTimersByTimeAsync(1_000);
    await run.overload();
    await run.settle();
    expect(run.videos).toHaveLength(5);
    run.client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still gives up when no frame follows an overload", async () => {
    const run = await streaming();
    await run.overload();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a waiting recovery when the stream stops", async () => {
    const run = await streaming();
    await run.overload();
    run.client.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.videos.length).toBeLessThanOrEqual(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the one-second backoff and the connecting status for a network failure", async () => {
    const run = await streaming();
    run.videos[0]!.error(new Error("network lost"));
    await run.settle();
    expect(run.onStatus).toHaveBeenLastCalledWith("connecting", "network lost");
    await vi.advanceTimersByTimeAsync(999);
    expect(run.videos).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.videos).toHaveLength(2);
    run.client.stop();
  });

  it("treats a refused recovery request as a network failure", async () => {
    const run = await streaming();
    run.refuseVideo();
    await run.overload();
    await run.settle();
    expect(run.videos).toHaveLength(2);
    expect(run.onStatus).toHaveBeenLastCalledWith("connecting", "stream 503");
    await vi.advanceTimersByTimeAsync(999);
    expect(run.videos).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.videos).toHaveLength(3);
    run.client.stop();
  });
});

describe("drag moves", () => {
  async function connected(platform: "ios" | "android" = "ios") {
    const run = setup(platform);
    run.client.start();
    await run.settle();
    const socket = run.sockets[0]!;
    if (platform === "ios") socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    else socket.onopen?.();
    socket.send.mockClear();
    const sent = (from = socket) =>
      from.send.mock.calls.map(([payload]) => {
        const message = JSON.parse(
          typeof payload === "string"
            ? payload
            : new TextDecoder().decode((payload as Uint8Array).subarray(1)),
        );
        const kind = message.action ?? message.type ?? message.button;
        return message.x === undefined ? kind : `${kind} ${message.x}`;
      });
    return { ...run, socket, sent };
  }

  it("sends a tap and the first move at once", async () => {
    const { client, sent } = await connected();
    client.sendTouch("begin", 0.1, 0);
    client.sendTouch("end", 0.1, 0);
    client.sendTouch("begin", 0.2, 0);
    client.sendTouch("move", 0.3, 0);
    expect(sent()).toEqual(["begin 0.1", "end 0.1", "begin 0.2", "move 0.3"]);
    client.stop();
  });

  it.each([
    ["ios", "begin", "end"],
    ["android", "down", "up"],
  ] as const)("sends only the newest %s position in each frame", async (platform, down, up) => {
    const { client, sent } = await connected(platform);
    client.sendTouch("begin", 0, 0);
    client.sendTouch("move", 0.1, 0);
    client.sendTouch("move", 0.2, 0);
    client.sendTouch("move", 0.3, 0);
    expect(sent()).toEqual([`${down} 0`, "move 0.1"]);
    await vi.advanceTimersByTimeAsync(16);
    expect(sent().slice(2)).toEqual(["move 0.3"]);
    client.sendTouch("move", 0.4, 0);
    client.sendTouch("move", 0.5, 0);
    client.sendTouch("end", 0.5, 0);
    expect(sent().slice(3)).toEqual(["move 0.5", `${up} 0.5`]);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(5);
    client.stop();
  });

  it("keeps every sample of a 60 Hz drag, so a fling keeps its speed", async () => {
    const { client, sent } = await connected();
    client.sendTouch("begin", 0, 0);
    for (let step = 1; step <= 6; step++) {
      client.sendTouch("move", step / 10, 0);
      await vi.advanceTimersByTimeAsync(17);
    }
    client.sendTouch("end", 0.6, 0);
    expect(sent()).toEqual([
      "begin 0",
      ...[1, 2, 3, 4, 5, 6].map((step) => `move ${step / 10}`),
      "end 0.6",
    ]);
    client.stop();
  });

  it("holds moves while the socket is backed up, but never the end of the drag", async () => {
    const { client, socket, sent } = await connected();
    client.sendTouch("begin", 0, 0);
    socket.bufferedAmount = 64;
    client.sendTouch("move", 0.1, 0);
    for (const x of [0.2, 0.3, 0.4]) {
      await vi.advanceTimersByTimeAsync(17);
      client.sendTouch("move", x, 0);
    }
    expect(sent()).toEqual(["begin 0", "move 0.1"]);
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(16);
    expect(sent().slice(2)).toEqual(["move 0.4"]);
    socket.bufferedAmount = 64;
    client.sendTouch("move", 0.5, 0);
    client.sendTouch("move", 0.6, 0);
    client.sendTouch("end", 0.7, 0);
    client.sendTouch("begin", 0.8, 0);
    expect(sent().slice(3)).toEqual(["move 0.6", "end 0.7", "begin 0.8"]);
    client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a held position before a button, so nothing overtakes it", async () => {
    const { client, sent } = await connected();
    client.sendTouch("begin", 0, 0);
    client.sendTouch("move", 0.1, 0);
    client.sendTouch("move", 0.2, 0);
    client.pressButton("home");
    expect(sent()).toEqual(["begin 0", "move 0.1", "move 0.2", "home"]);
    client.stop();
  });

  it("coalesces the 3D view's raw touches with the same finger rules", async () => {
    const { client, sent } = await connected();
    client.sendRawTouch("begin", 0, 0);
    client.sendRawTouch("move", 0.1, 0);
    client.sendRawTouch("move", 0.2, 0);
    client.sendRawTouch("move", 0.3, 0);
    client.sendRawTouch("end", 0.3, 0);
    expect(sent()).toEqual(["begin 0", "move 0.1", "move 0.3", "end 0.3"]);
    client.stop();
  });

  it("does not carry a held position onto a replacement socket", async () => {
    const { client, socket, sockets, sent, settle } = await connected();
    client.sendTouch("begin", 0, 0);
    client.sendTouch("move", 0.1, 0);
    client.sendTouch("move", 0.2, 0);
    socket.onclose?.({ code: 1006, reason: "" });
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    const replacement = sockets[1]!;
    replacement.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(["begin 0", "move 0.1"]);
    expect(replacement.send).not.toHaveBeenCalled();
    client.stop();
  });
});
