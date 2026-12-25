import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SidebarSlowRequestWarning } from "./SidebarSlowRequestWarning";
import { acknowledgeRpcRequest, trackRpcRequestSent } from "./requestLatencyState";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { SidebarDatabaseLogWarning } from "./SidebarDatabaseLogWarning";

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

const GiB = 1024 ** 3;

const computer = (label: string, phase: "connected" | "offline" = "connected") =>
  [
    EnvironmentId.make(label),
    {
      connection: { phase, error: null, traceId: null },
      entry: { target: { label } },
      serverConfig: null,
    } as unknown as EnvironmentPresentation,
  ] as const;

const pressure = (label: string, overrides: Partial<HostPressure>) =>
  [EnvironmentId.make(label), { ...CALM_HOST_PRESSURE, ...overrides }] as const;

/** Another disk is even shorter; the warning must quote the database's own. */
const filling = {
  disk: "severe",
  diskFreeBytes: 3 * GiB,
  databaseLog: { bytes: 9 * GiB, freeBytes: 8 * GiB },
} as const;

const show = (
  computers: ReadonlyArray<ReturnType<typeof computer>>,
  pressures: ReadonlyArray<ReturnType<typeof pressure>>,
) => {
  const seeded = { skipInitialRun: true };
  const registry = AtomRegistry.make({
    initialValues: [
      [connectionAtomRuntime.layer, Layer.effectContext(Effect.never), seeded],
      [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }, seeded],
      [environmentCatalog.networkStatusValueAtom, "online", seeded],
      [environmentPresentations.presentationsAtom, new Map(computers), seeded],
      [environmentHostPressureAtom, new Map(pressures), seeded],
    ],
  });
  registry.mount(connectionAtomRuntime);
  registry.mount(environmentCatalog.catalogValueAtom);
  registry.mount(environmentCatalog.networkStatusValueAtom);
  registry.mount(environmentPresentations.presentationsAtom);
  registry.mount(environmentHostPressureAtom);
  return render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <SidebarMenu>
          <SidebarDatabaseLogWarning />
        </SidebarMenu>
        <span>ready</span>
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
};

it("names the computer, its log and free space, and says what to do", async () => {
  await using screen = await show([computer("Studio")], [pressure("Studio", filling)]);
  await screen.getByRole("button", { name: "Database log is filling the disk on Studio" }).click();
  await expect.element(page.getByText(/^Studio: log 9.*GB, 8.*GB free$/)).toBeVisible();
  await expect.element(page.getByText(/Close that program/)).toBeVisible();
});

it("stays hidden for ordinary disk pressure, an older server and a disconnected computer", async () => {
  await using screen = await show(
    [computer("Studio"), computer("Away", "offline")],
    [pressure("Studio", { disk: "severe", diskFreeBytes: GiB }), pressure("Away", filling)],
  );
  await expect.element(screen.getByText("ready")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Database log/ })).not.toBeInTheDocument();
});
