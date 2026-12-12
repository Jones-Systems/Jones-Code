import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { startSlowRpcRequestToasts } from "../../components/SlowRpcRequestToastCoordinator";
import { ToastProvider } from "../../components/ui/toast";
import { acknowledgeRpcRequest, trackRpcRequestSent } from "../../rpc/requestLatencyState";

it("names only the machines with outstanding slow requests before expanding the warning", async () => {
  await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
  const stop = startSlowRpcRequestToasts();
  const mini = { environmentId: "a", environmentLabel: "Dev’s Mac mini (2)" };
  try {
    await act(() => {
      using _timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      trackRpcRequestSent("1", { ...mini, method: "first" });
      trackRpcRequestSent("2", { ...mini, method: "second" });
      trackRpcRequestSent("3", { environmentId: "b", environmentLabel: "home", method: "third" });
      trackRpcRequestSent("4", { environmentId: "c", environmentLabel: "VPS", method: "fast" });
      acknowledgeRpcRequest("4");
      vi.advanceTimersByTime(15_000);
    });
    await expect.element(page.getByText("Mini and Laptop · Some requests are slow")).toBeVisible();
    const show = page.getByRole("button", { name: "Show requests" });
    await expect.element(show).toHaveTextContent("3 requests waiting longer than 15s.");
    await show.click();
    await expect.element(page.getByText("second · Dev’s Mac mini (2)")).toBeVisible();
    await page.getByRole("button", { name: "Hide requests" }).click();

    await act(() => acknowledgeRpcRequest("1"));
    await expect.element(show).toHaveTextContent("2 requests waiting longer than 15s.");
    await expect.element(page.getByText("Mini and Laptop · Some requests are slow")).toBeVisible();
    await act(() => acknowledgeRpcRequest("2"));
    await expect
      .element(page.getByText("Laptop · Some requests are slow", { exact: true }))
      .toBeVisible();
    await act(() => acknowledgeRpcRequest("3"));
    await expect.element(show).not.toBeInTheDocument();
  } finally {
    stop();
    for (const id of ["1", "2", "3", "4"]) acknowledgeRpcRequest(id);
  }
});
