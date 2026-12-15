import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SidebarSlowRequestWarning } from "./SidebarSlowRequestWarning";
import { acknowledgeRpcRequest, trackRpcRequestSent } from "./requestLatencyState";

it("names only the machines with outstanding slow requests in the sidebar footer, never as a toast", async () => {
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ToastProvider>
        <SidebarProvider>
          <SidebarMenu>
            <SidebarSlowRequestWarning />
          </SidebarMenu>
        </SidebarProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>,
  );
  expect(screen.container.querySelector("[data-slow-requests]")).toBeNull();
  const mini = { environmentId: "a", environmentLabel: "Dev’s Mac mini (2)" };
  const startedAt = new Date("2026-12-14T09:05:00Z");
  try {
    await act(() => {
      using _timers = fakeTimers({ now: startedAt });
      trackRpcRequestSent("1", { ...mini, method: "first" });
      trackRpcRequestSent("2", { ...mini, method: "second" });
      trackRpcRequestSent("3", { environmentId: "b", environmentLabel: "home", method: "third" });
      trackRpcRequestSent("4", { environmentId: "c", environmentLabel: "VPS", method: "fast" });
      acknowledgeRpcRequest("4");
      vi.advanceTimersByTime(15_000);
    });
    const icon = screen.getByRole("button", { name: "Mini and Laptop · Some requests are slow" });
    await expect.element(icon).toBeVisible();
    expect(icon.element().textContent).toBe("");
    // A toast would put the title on screen before the popover opens.
    await expect
      .element(page.getByText("Some requests are slow", { exact: false }))
      .not.toBeInTheDocument();

    await icon.click();
    await expect
      .element(page.getByRole("heading", { name: "Mini and Laptop · Some requests are slow" }))
      .toBeVisible();
    await expect.element(page.getByText("3 requests waiting longer than 15s.")).toBeVisible();
    await expect.element(page.getByText("second · Dev’s Mac mini (2)")).toBeVisible();
    await expect.element(page.getByText("third · home")).toBeVisible();
    await expect
      .element(page.getByText(`Started ${startedAt.toLocaleTimeString()}`).first())
      .toBeVisible();

    await act(() => acknowledgeRpcRequest("1"));
    await expect.element(page.getByText("2 requests waiting longer than 15s.")).toBeVisible();
    await act(() => acknowledgeRpcRequest("2"));
    await expect
      .element(screen.getByRole("button", { name: "Laptop · Some requests are slow", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("1 request waiting longer than 15s.")).toBeVisible();
    await act(() => acknowledgeRpcRequest("3"));
    await expect.element(icon).not.toBeInTheDocument();
    expect(screen.container.querySelector("[data-slow-requests]")).toBeNull();
  } finally {
    for (const id of ["1", "2", "3", "4"]) acknowledgeRpcRequest(id);
  }
});
