import { describe, expect, it, vi } from "vite-plus/test";

import { start, stop } from "./device-stream.browser";

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    length >>> 24,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

function viewerFixture(supported: boolean) {
  vi.useFakeTimers();
  const configured: string[] = [];
  vi.stubGlobal(
    "VideoDecoder",
    class {
      static isConfigSupported = async () => ({ supported });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure(config: VideoDecoderConfig) {
        configured.push(config.codec);
        this.state = "configured";
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  const sockets: InputSocket[] = [];
  class InputSocket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (event: { data: ArrayBuffer }) => void;
    onclose?: (event: { code: number; reason: string }) => void;
    send = vi.fn();
    constructor() {
      sockets.push(this);
    }
    close() {}
  }
  vi.stubGlobal("WebSocket", InputSocket);
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requested: string[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requested.push(new URL(url).pathname);
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response(null));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            init.signal?.addEventListener("abort", () => body.error(new Error("aborted")));
          },
        }),
      ),
    );
  });
  vi.stubGlobal("ReactNativeWebView", { postMessage() {} });
  start({
    platform: "ios",
    deviceId: "sim",
    access: {
      httpBase: "https://environment.test/api/device-hub",
      wsBase: "wss://environment.test/api/device-hub",
      credentials: false,
      query: {},
    },
    colors: {
      background: "black",
      foreground: "white",
      muted: "gray",
      buttonBackground: "black",
      buttonForeground: "white",
      buttonBorder: "gray",
    },
    labels: {
      screen: "iOS Simulator screen",
      reconnectingControls: "Reconnecting device controls...",
    },
  });
  return { configured, requested, videoBodies, sockets };
}

describe("native iOS simulator viewer", () => {
  it("drops a drag across an input reconnect and accepts the next tap", async () => {
    try {
      const { sockets } = viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      screen.setPointerCapture = vi.fn();
      const pointer = (type: string, pointerId: number) =>
        screen.dispatchEvent(new PointerEvent(type, { pointerId, clientX: 12, clientY: 34 }));
      const first = sockets[0]!;
      first.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      pointer("pointerdown", 1);
      expect(first.send).toHaveBeenCalledOnce();
      first.onclose?.({ code: 1006, reason: "" });
      await vi.advanceTimersByTimeAsync(1_000);
      const next = sockets[1]!;
      next.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      pointer("pointermove", 1);
      pointer("pointerup", 1);
      expect(next.send).not.toHaveBeenCalled();
      pointer("pointerdown", 2);
      pointer("pointerup", 2);
      expect(next.send).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each([{ supported: true, image: "" }])(
    "streams H.264 when WebCodecs decodes it, else MJPEG (supported: $supported)",
    async ({ supported, image }) => {
      try {
        const { configured, requested, videoBodies } = viewerFixture(supported);
        await vi.advanceTimersByTimeAsync(0);
        expect(requested).toContain("/api/device-hub/vendor/serve-sim/helper/sim/stream.avcc");
        videoBodies[0]!.enqueue(new Uint8Array(envelope(1, [1, 0x64, 0x00, 0x33])));
        await vi.advanceTimersByTimeAsync(0);
        expect(configured).toEqual(supported ? ["avc1.640033"] : []);
        const img = document.querySelector("img")!;
        expect(img.src && new URL(img.src).pathname).toBe(image);
        expect(img.style.display).toBe(supported ? "none" : "block");
      } finally {
        stop();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("lets Tab and Shift+Tab leave the screen before input connects", async () => {
    try {
      viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      for (const shiftKey of [false, true]) {
        const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey, cancelable: true });
        screen.dispatchEvent(tab);
        expect(tab.defaultPrevented).toBe(false);
      }
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
