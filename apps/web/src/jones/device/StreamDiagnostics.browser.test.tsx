import "~/index.css";
import type { DeviceStreamClient } from "@t3tools/client-runtime/device/stream";
import type { StreamDiagnostics } from "@t3tools/client-runtime/jones/device/stream-diagnostics";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { StreamDiagnosticsOverlay, useStreamDiagnosticsSetting } from "./StreamDiagnostics";

function Harness(props: { readonly stream: DeviceStreamClient }) {
  const [enabled, setEnabled] = useStreamDiagnosticsSetting();
  return (
    <div className="relative h-80 w-96">
      <button onClick={() => setEnabled(!enabled)}>Toggle</button>
      <StreamDiagnosticsOverlay stream={props.stream} route="direct" />
    </div>
  );
}

it("records nothing until it is turned on, and stops when it is turned off", async () => {
  using _timers = fakeTimers();
  using _setting = { [Symbol.dispose]: () => localStorage.clear() };
  const setDiagnostics = vi.fn((_recorder: StreamDiagnostics | null) => {});
  const stream = { setDiagnostics } as unknown as DeviceStreamClient;
  await using screen = await render(<Harness stream={stream} />, { router: false });
  const overlay = screen.getByLabelText("Stream diagnostics");
  await expect.element(overlay).not.toBeInTheDocument();
  expect(setDiagnostics).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);

  await screen.getByText("Toggle").click();
  await expect.element(overlay).toBeVisible();
  const recorder = setDiagnostics.mock.lastCall![0]!;
  recorder.attach(() => "h264-http");
  recorder.painted(1206, 2622);
  recorder.reconnected("decoder-overload");
  await act(async () => void vi.advanceTimersByTime(1_000));
  await expect.element(overlay.getByText("H.264 over HTTP, direct")).toBeVisible();
  await expect.element(overlay.getByText("1206 × 2622")).toBeVisible();
  await expect.element(overlay.getByText("decoder-overload ×1")).toBeVisible();

  await screen.getByText("Toggle").click();
  await expect.element(overlay).not.toBeInTheDocument();
  expect(setDiagnostics).toHaveBeenLastCalledWith(null);
  expect(vi.getTimerCount()).toBe(0);
});
