/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the environment connection is replaced; the view and stream client are real. */
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";

vi.mock(import("~/state/device"), async (original) => ({
  ...(await original()),
  useDeviceHubAccess: () => access,
}));
import { DeviceStreamView } from "~/components/device/DeviceStreamView";

const access = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: true };

const FULL = { width: 1206, height: 2622 };
const SMALLER = { width: 588, height: 1280 };

const DESCRIPTION = 1;
const KEYFRAME = 2;
const envelope = (tag: number, payload: number[]) => {
  const bytes = new Uint8Array(5 + payload.length);
  new DataView(bytes.buffer).setUint32(0, payload.length + 1);
  bytes[4] = tag;
  bytes.set(payload, 5);
  return bytes;
};

async function setup() {
  const resources = new AsyncDisposableStack();
  const registry = AtomRegistry.make();
  resources.defer(() => registry.dispose());
  let video!: ReadableStreamDefaultController<Uint8Array>;
  const videoRequests: string[] = [];
  resources.use(
    stubGlobal("fetch", async (url: string) => {
      if (!url.includes("stream.avcc")) return new Response("{}");
      videoRequests.push(url);
      return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (video = c) }));
    }),
  );
  let encoded = FULL;
  resources.use(
    stubGlobal(
      "VideoDecoder",
      class {
        static isConfigSupported = async () => ({ supported: true });
        state = "unconfigured";
        decodeQueueSize = 0;
        readonly output: (frame: VideoFrame) => void;
        constructor(callbacks: VideoDecoderInit) {
          this.output = callbacks.output;
        }
        configure() {
          this.state = "configured";
        }
        decode() {
          const source = new OffscreenCanvas(encoded.width, encoded.height);
          source.getContext("2d")!.fillRect(0, 0, 1, 1);
          this.output(new VideoFrame(source, { timestamp: 0 }));
        }
        close() {
          this.state = "closed";
        }
      },
    ),
  );
  const touches: Array<{ type: string; x: number; y: number }> = [];
  type InputSocket = { onmessage?: (event: { data: ArrayBuffer }) => void };
  const opened = Promise.withResolvers<InputSocket>();
  resources.use(
    stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 1;
        bufferedAmount = 0;
        onmessage?: (event: { data: ArrayBuffer }) => void;
        constructor() {
          opened.resolve(this);
        }
        send(message: Uint8Array) {
          const body: unknown = JSON.parse(new TextDecoder().decode(message.subarray(1)));
          if (typeof body === "object" && body !== null && "x" in body)
            touches.push(body as (typeof touches)[number]);
        }
        close() {}
      },
    ),
  );
  const screen = resources.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <div style={{ width: 500, height: 700, display: "flex" }}>
          <DeviceStreamView
            hostId="local"
            environmentId={EnvironmentId.make("test")}
            deviceId="phone"
            platform="ios"
            visible
            allowPhoneView={false}
          />
        </div>
      </RegistryContext.Provider>,
    ),
  );
  const input = await opened.promise;
  const receive = (tag: number, body?: unknown) =>
    act(async () => {
      const json = new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body));
      input.onmessage?.({ data: Uint8Array.of(tag, ...json).buffer });
    });
  const canvas = () => screen.container.querySelector("canvas")!;
  /** The hub restarts its encoder at a new size in the middle of the same response. */
  const encodeAt = async (size: typeof FULL) => {
    encoded = size;
    await act(async () => {
      video.enqueue(envelope(DESCRIPTION, [1, 0x64, 0, 0x1f]));
      video.enqueue(envelope(KEYFRAME, [9]));
    });
    await expect.poll(() => [canvas().width, canvas().height]).toEqual([size.width, size.height]);
  };
  /** Taps where the upright picture shows its point (0.25, 0.1). */
  const tap = async () => {
    const surface = screen.container.querySelector<HTMLElement>('[role="application"] > div')!;
    surface.setPointerCapture = () => {};
    const rect = surface.getBoundingClientRect();
    const at = {
      bubbles: true,
      pointerId: 1,
      button: 0,
      clientX: rect.left + rect.width * 0.25,
      clientY: rect.top + rect.height * 0.1,
    };
    touches.length = 0;
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerdown", at));
      surface.dispatchEvent(new PointerEvent("pointerup", at));
    });
    return { rect, touches: [...touches] };
  };
  await receive(0x83);
  return Object.assign(resources, { receive, encodeAt, tap, videoRequests });
}

it("keeps taps on target at both video sizes and after rotation, on one connection", async () => {
  await using view = await setup();
  const near = (x: number, y: number) =>
    ["begin", "end"].map((type) =>
      expect.objectContaining({ type, x: expect.closeTo(x, 3), y: expect.closeTo(y, 3) }),
    );
  for (const [orientation, x, y] of [
    ["portrait", 0.25, 0.1],
    ["landscape_left", 0.1, 0.75],
    ["landscape_right", 0.9, 0.25],
  ] as const) {
    await view.receive(0x82, { ...FULL, orientation });
    await view.encodeAt(FULL);
    const full = await view.tap();
    expect(full.touches).toEqual(near(x, y));
    await view.encodeAt(SMALLER);
    const smaller = await view.tap();
    expect(smaller.touches).toEqual(near(x, y));
    // The picture keeps its place on screen, so the same spot is the same control.
    expect(smaller.rect).toEqual(full.rect);
    // A hub that reports the encoded size instead maps to the same point.
    await view.receive(0x82, { ...SMALLER, orientation });
    expect((await view.tap()).touches).toEqual(near(x, y));
  }
  expect(view.videoRequests).toHaveLength(1);
});
