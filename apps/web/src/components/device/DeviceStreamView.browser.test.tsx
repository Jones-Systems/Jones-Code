import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../test/render";

vi.mock(import("~/state/device"), async (original) => ({
  ...(await original()),
  useDeviceHubAccess: () => access,
}));
vi.mock(import("./DevicePhoneViewport"), () => ({
  DevicePhoneViewport: () => <></>,
}));
vi.mock(import("./DeviceDuoViewport"), () => ({
  DeviceDuoViewport: () => <></>,
}));
import { DeviceStreamView } from "./DeviceStreamView";

const access = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: true };
function setup(duo = false) {
  const registry = AtomRegistry.make();
  const touches: unknown[] = [];
  const image = vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(() => {});
  // Flat views use MJPEG. The Duo renders the AVCC feed and uses a real input client.
  const decoder = stubGlobal(
    "VideoDecoder",
    duo
      ? class {
          static async isConfigSupported() {
            return { supported: true };
          }
          state = "unconfigured";
          decodeQueueSize = 0;
          readonly callbacks: VideoDecoderInit;
          constructor(callbacks: VideoDecoderInit) {
            this.callbacks = callbacks;
          }
          configure() {
            this.state = "configured";
          }
          decode() {
            const source = document.createElement("canvas");
            const frame = Object.assign(source, {
              displayWidth: 400,
              displayHeight: 800,
              close() {},
            });
            this.callbacks.output(frame as unknown as VideoFrame);
          }
          close() {
            this.state = "closed";
          }
        }
      : undefined,
  );
  if (!duo) Reflect.deleteProperty(globalThis, "VideoDecoder");
  const fetch = stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/stream.avcc")) return new Response("prime");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          // One codec description and one keyframe, with the connection held open.
          controller.enqueue(Uint8Array.of(0, 0, 0, 5, 1, 1, 0x64, 0, 0x1f, 0, 0, 0, 2, 2, 2));
          init.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      }),
    );
  });
  // The client opens its input socket only after the MJPEG prime resolves.
  type InputSocket = {
    onmessage?: (event: { data: ArrayBuffer }) => void;
  };
  let open!: (socket: InputSocket) => void;
  const opened = new Promise<InputSocket>((resolve) => {
    open = resolve;
  });
  const socket = stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        open(this);
      }
      onmessage?: (event: { data: ArrayBuffer }) => void;
      send(message: string | Uint8Array) {
        if (typeof message !== "string" && message[0] === 0x03) {
          touches.push(JSON.parse(new TextDecoder().decode(message.subarray(1))));
        }
      }
      close() {}
    },
  );
  return {
    view: () => (
      <RegistryContext.Provider value={registry}>
        <div style={{ width: 400, height: 800 }}>{view(duo)}</div>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      registry.dispose();
      image.mockRestore();
      socket[Symbol.dispose]();
      fetch[Symbol.dispose]();
      decoder[Symbol.dispose]();
    },
    touches,
    async configure(inputUnavailable = false, config = {}) {
      const json = new TextEncoder().encode(
        JSON.stringify({
          width: 400,
          height: 800,
          orientation: "portrait",
          inputUnavailable,
          ...config,
        }),
      );
      const packet = new Uint8Array(1 + json.length);
      packet[0] = 0x82;
      packet.set(json, 1);
      const input = await opened;
      input.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      input.onmessage?.({ data: packet.buffer });
    },
  };
}

function view(duo: boolean) {
  return (
    <DeviceStreamView
      hostId="local"
      environmentId={EnvironmentId.make("test")}
      deviceId="test"
      platform="ios"
      visible
      allowPhoneView={duo}
      deviceName={duo ? "iPhone Duo" : "iPhone"}
      renderControls={(controls) => (
        <>
          <output>
            {controls.handle?.inputConnected ? "Input connected" : "Input disconnected"}
          </output>
          {controls.foldingControls}
        </>
      )}
    />
  );
}

// router: false because the device view renders no links and never navigates.
const options = { router: false } as const;

function flatPointer(container: HTMLElement) {
  const surface = container.querySelector("canvas")!.parentElement!.parentElement!;
  // Synthetic IDs exercise concurrent touches independently of the browser's capture state.
  surface.setPointerCapture = () => {};
  const rect = new DOMRect(0, 0, 400, 800);
  surface.getBoundingClientRect = () => rect;
  return {
    send(type: string, pointerId: number, x = 0.25, y = 0.25) {
      surface.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId,
          pointerType: "touch",
          clientX: rect.left + rect.width * x,
          clientY: rect.top + rect.height * y,
        }),
      );
    },
  };
}

it.each(["pointerup"])(
  "ends the owned flat pointer exactly once on %s, then accepts a new pointer",
  async (ending) => {
    using input = setup();
    const { configure, touches } = input;
    await using screen = await render(input.view(), options);
    await act(async () => configure());
    await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
    const { send } = flatPointer(screen.container);
    send("pointerdown", 7);
    send("pointermove", 7, 0.5, 0.5);
    send("lostpointercapture", 8, 0, 0);
    // Capture loss reports its own point; the end must still use the last move.
    const at = ending === "lostpointercapture" ? 0 : 0.5;
    send(ending, 7, at, at);
    send("lostpointercapture", 7, 0, 0);
    send("pointerup", 7);
    send("pointermove", 7);
    send("pointerdown", 9);
    send("pointerup", 9);
    expect(touches).toEqual([
      { type: "begin", x: 0.25, y: 0.25 },
      { type: "move", x: 0.5, y: 0.5 },
      { type: "end", x: 0.5, y: 0.5 },
      { type: "begin", x: 0.25, y: 0.25 },
      { type: "end", x: 0.25, y: 0.25 },
    ]);
  },
);

it("lets Tab and Shift+Tab leave the screen while input is unavailable", async () => {
  using input = setup();
  await using screen = await render(
    <>
      <button type="button">Before</button>
      {input.view()}
      <button type="button">After</button>
    </>,
    options,
  );
  await act(() => input.configure(true));
  await expect.element(screen.getByText("Input disconnected", { exact: true })).toBeVisible();
  const deviceScreen = screen.getByRole("application");
  deviceScreen.element().focus();
  await userEvent.tab();
  await expect.element(screen.getByRole("button", { name: "After" })).toHaveFocus();
  deviceScreen.element().focus();
  await userEvent.tab({ shift: true });
  await expect.element(screen.getByRole("button", { name: "Before" })).toHaveFocus();
});

it("updates a Duo viewer from native angle and orientation when command fields are stale", async () => {
  using input = setup(true);
  await using screen = await render(input.view(), options);
  const legacy = {
    supportsHingeAngle: true,
    supportsPhysicalOrientation: true,
    hingeAngle: 180,
    hingePose: "open",
    tableMode: false,
  };
  await act(() =>
    input.configure(false, {
      ...legacy,
      screenId: 1,
      observedDeviceState: { hingeAngle: 80, physicalOrientation: "facedown", tableMode: true },
    }),
  );
  const tent = screen.getByRole("button", { name: "Tent stand" });
  await expect.element(tent).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: "Open", exact: true }))
    .toHaveAttribute("aria-pressed", "false");

  await act(() =>
    input.configure(false, {
      ...legacy,
      screenId: 3,
      screenOrientation: "portrait",
      observedDeviceState: { hingeAngle: 90, physicalOrientation: "portrait", tableMode: false },
    }),
  );
  await expect.element(tent).toHaveAttribute("aria-pressed", "false");
  await expect
    .element(screen.getByRole("button", { name: "Book", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await act(() =>
    input.configure(false, {
      ...legacy,
      screenId: 3,
      screenOrientation: "portrait",
      observedDeviceState: {
        hingeAngle: 90,
        physicalOrientation: "landscape-left",
        tableMode: false,
      },
    }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Laptop stand", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
});
