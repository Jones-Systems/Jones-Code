import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDeviceStreamClient } from "../../device/stream.ts";
import { createStreamDiagnostics } from "./streamDiagnostics.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reports rates and frame gaps over the recent window, and totals since it began", () => {
  let at = 0;
  const run = createStreamDiagnostics(() => at);
  run.attach(() => "h264-http");
  // A burst long before the window must not count.
  run.received(1_000_000, 3);
  run.painted(100, 200);
  at = 10_000;
  for (let frame = 0; frame < 40; frame++) {
    at += frame === 20 ? 200 : 20;
    run.received(500, frame === 39 ? 2 : 0);
    run.painted(1206, 2622);
  }
  run.dropped(4);
  run.reconnected("network");
  run.reconnected("network");
  run.fellBack("to-mjpeg");
  expect(run.snapshot()).toEqual({
    transport: "h264-http",
    receivedFps: 8,
    bitsPerSecond: 32_000,
    decodeQueue: 2,
    droppedFrames: 4,
    paintedFps: 8,
    frameGapMs: { p50: 20, p95: 20, max: 200 },
    size: { width: 1206, height: 2622 },
    fallbacks: { "to-mjpeg": 1 },
    reconnects: { network: 2 },
  });
  at += 60_000;
  expect(run.snapshot()).toMatchObject({ receivedFps: 0, paintedFps: 0, frameGapMs: null });
});

it("says what it cannot see instead of reporting zero", () => {
  const run = createStreamDiagnostics();
  run.attach(() => "mjpeg");
  expect(run.snapshot()).toMatchObject({
    receivedFps: null,
    paintedFps: null,
    bitsPerSecond: null,
    decodeQueue: null,
    droppedFrames: null,
    size: null,
  });
});

it("records a live stream only while attached, without copying error text", async () => {
  let decoder!: { output: (frame: VideoFrame) => void; decodeQueueSize: number };
  vi.stubGlobal(
    "VideoDecoder",
    class {
      static isConfigSupported = async () => ({ supported: true });
      state = "unconfigured";
      decodeQueueSize = 0;
      readonly output: (frame: VideoFrame) => void;
      constructor(callbacks: VideoDecoderInit) {
        this.output = callbacks.output;
        decoder = this;
      }
      configure() {
        this.state = "configured";
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  let video!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
    url.includes("stream.avcc")
      ? new Response(
          new ReadableStream<Uint8Array>({
            start(body) {
              video = body;
              init.signal!.addEventListener("abort", () => body.error(init.signal!.reason));
            },
          }),
        )
      : new Response("prime"),
  );
  const client = createDeviceStreamClient(
    {
      platform: "ios",
      deviceId: "phone",
      access: { httpBase: "https://test", wsBase: "wss://test", credentials: false, query: {} },
    },
    { present: () => true },
    {
      onStatus() {},
      onScreen() {},
      onUnauthorized() {},
      onMjpegFallback() {},
      onInputConnected() {},
    },
  );
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const push = (...bytes: number[]) => {
    video.enqueue(new Uint8Array(bytes));
    return settle();
  };
  const description = [0, 0, 0, 5, 1, 1, 0x64, 0, 0x1f];
  const frame = { displayWidth: 400, displayHeight: 800, close() {} } as unknown as VideoFrame;
  client.start();
  await settle();
  await push(...description, 0, 0, 0, 2, 2, 0);
  decoder.output(frame);

  const run = createStreamDiagnostics();
  expect(run.snapshot().transport).toBeNull();
  client.setDiagnostics(run);
  await push(0, 0, 0, 3, 3, 0, 0);
  decoder.output(frame);
  expect(run.snapshot()).toMatchObject({
    transport: "h264-http",
    receivedFps: 1,
    paintedFps: 1,
    bitsPerSecond: 16,
    droppedFrames: 0,
    size: { width: 400, height: 800 },
    reconnects: {},
  });
  decoder.decodeQueueSize = 9;
  await push(0, 0, 0, 2, 3, 0);
  await settle();
  // The nine frames still queued, and the one that found them there.
  expect(run.snapshot()).toMatchObject({
    droppedFrames: 10,
    reconnects: { "decoder-overload": 1 },
  });
  await push(...description, 0, 0, 0, 2, 2, 0);
  video.error(new Error("https://test/?grant=secret"));
  await settle();
  const recorded = run.snapshot();
  expect(recorded.reconnects).toEqual({ "decoder-overload": 1, network: 1 });
  expect(JSON.stringify(recorded)).not.toContain("secret");

  client.setDiagnostics(null);
  await vi.advanceTimersByTimeAsync(1_000);
  await push(...description, 0, 0, 0, 2, 2, 0);
  decoder.output(frame);
  expect(run.snapshot().receivedFps).toBe(recorded.receivedFps);
  client.stop();
  expect(run.snapshot().transport).toBeNull();
});
