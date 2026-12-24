/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the environment connection is replaced; the view, stream client and toasts are real. */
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
import { ToastProvider } from "~/components/ui/toast";

const access = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: true };

async function setup() {
  const resources = new AsyncDisposableStack();
  const registry = AtomRegistry.make();
  resources.defer(() => registry.dispose());
  const image = vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(() => {});
  resources.defer(() => image.mockRestore());
  // Input needs no video, so leave the stream on MJPEG without a decoder.
  resources.use(stubGlobal("VideoDecoder", undefined));
  Reflect.deleteProperty(globalThis, "VideoDecoder");
  resources.use(stubGlobal("fetch", () => Promise.resolve(new Response("prime"))));
  const pastes: unknown[] = [];
  type InputSocket = { onmessage?: (event: { data: ArrayBuffer }) => void };
  const opened = Promise.withResolvers<InputSocket>();
  resources.use(
    stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 1;
        onmessage?: (event: { data: ArrayBuffer }) => void;
        constructor() {
          opened.resolve(this);
        }
        send(message: Uint8Array) {
          if (message[0] === 0x12)
            pastes.push(JSON.parse(new TextDecoder().decode(message.subarray(1))));
        }
        close() {}
      },
    ),
  );
  const screen = resources.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <div style={{ width: 400, height: 800 }}>
            <DeviceStreamView
              hostId="local"
              environmentId={EnvironmentId.make("test")}
              deviceId="test"
              platform="ios"
              visible
              allowPhoneView={false}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    ),
  );
  const input = await opened.promise;
  const receive = (tag: number, body?: unknown) =>
    act(async () => {
      const json = new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body));
      input.onmessage?.({ data: Uint8Array.of(tag, ...json).buffer });
    });
  const paste = (text: string) =>
    act(async () => {
      const clipboardData = new DataTransfer();
      if (text) clipboardData.setData("text/plain", text);
      screen.container
        .querySelector('[role="application"]')!
        .dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
    });
  return Object.assign(resources, { screen, receive, paste, pastes });
}

it("sends a paste to the simulator and says when it fails", async () => {
  await using view = await setup();
  const { screen, receive, paste, pastes } = view;
  await receive(0x83);
  await paste("first line\nsecond");
  expect(pastes).toEqual([{ requestId: 1, text: "first line\nsecond" }]);
  await receive(0x92, { requestId: 1, ok: true });
  expect(document.body.textContent).not.toContain("paste");
  await paste("again");
  await receive(0x92, { requestId: 2, ok: false, error: "Could not paste into the simulator" });
  await expect
    .element(screen.getByText("The simulator could not paste this text. Try again."))
    .toBeVisible();
});

it("says why nothing was pasted when input is not connected or the clipboard has no text", async () => {
  await using view = await setup();
  const { screen, paste, pastes } = view;
  await paste("text");
  await expect
    .element(screen.getByText("Could not paste because the device is not connected. Try again."))
    .toBeVisible();
  await paste("");
  await expect.element(screen.getByText("Only text can be pasted into this device.")).toBeVisible();
  expect(pastes).toEqual([]);
});
