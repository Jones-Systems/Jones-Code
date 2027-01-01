/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import { act, render as renderTest, type Screen } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStatusSnapshot } from "@t3tools/contracts/hostStatus";

import { expect, it, vi } from "vite-plus/test";

import { observeHostStatus } from "../../hostStatus";
import { TooltipProvider } from "../ui/tooltip";
import { clearRetainedHostStatus, HostStatusIndicators } from "./HostStatusIndicators";

vi.mock("../../hostStatus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hostStatus")>()),
  observeHostStatus: vi.fn(),
}));

let container: HTMLDivElement;
let root: Screen;
let receive: (snapshot: HostStatusSnapshot | null) => void;
const observed = new Set<Element>();

async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      // The window shares one observer. Unmount must release both the container and measurement.
      const mounted = observed.size;
      await act(async () => screen?.unmount());
      expect(mounted).toBe(2);
      expect(observed.size).toBe(0);
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.clearAllMocks();
        vi.useRealTimers();
      }
    }
  }
  try {
    vi.setSystemTime(new Date("2026-10-21T12:00:00.000Z"));
    clearRetainedHostStatus(EnvironmentId.make("remote-a"));
    clearRetainedHostStatus(EnvironmentId.make("remote-b"));
    expect(observed.size).toBe(0);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(target: Element) {
          observed.add(target);
        }
        unobserve(target: Element) {
          observed.delete(target);
        }
        disconnect() {
          throw new Error("A single component must not disconnect the shared observer");
        }
      },
    );
    vi.mocked(observeHostStatus).mockImplementation((_visibility, listener, _request, cache) => {
      receive = (snapshot) => {
        if (cache) cache.snapshot = snapshot;
        listener(snapshot);
      };
      return () => {};
    });
    ownedContainer = container = document.createElement("div");
    container.style.width = "1000px";
    document.body.appendChild(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;
    await act(async () => {
      await root.rerender(
        <TooltipProvider>
          <HostStatusIndicators environmentId={EnvironmentId.make("remote-a")} />
        </TooltipProvider>,
      );
    });

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

it("keeps one bubble per host while live samples update both metric colors and accessible detail", async () => {
  await using _fixture = await setupTest();
  const bubbles = () => Array.from(container.querySelectorAll('[role="img"]'));
  expect(bubbles().map((bubble) => bubble.textContent)).toEqual([
    "VPS · — · —",
    "Test · — · —",
    "Mini · — · —",
    "Laptop · — · —",
  ]);
  expect(bubbles().every((bubble) => bubble.className.includes("bg-muted"))).toBe(true);
  await act(async () =>
    receive({
      hosts: [
        {
          id: "vps",
          status: "available",
          cpuUsagePercent: 23,
          logicalCpuCount: 16,
          occupiedMemoryBytes: 12 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
          availableMemoryBytes: 4 * 1024 ** 3,
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        },
      ],
    }),
  );
  expect(bubbles()).toHaveLength(4);
  expect(bubbles()[0]?.textContent).toBe("VPS · 23% · 4 GB");
  expect(bubbles()[0]?.className).toContain("bg-yellow-500/8");
  expect(bubbles()[0]?.getAttribute("aria-label")).toContain("CPU 23%");
  expect(bubbles()[0]?.getAttribute("aria-label")).toContain("RAM 4 GB available of 16 GB");
  expect(bubbles()[0]?.querySelector("[data-host-cpu]")?.className).toContain("text-emerald-700");
  expect(bubbles()[0]?.querySelector("[data-host-ram]")?.className).toContain("dark:text-yellow-");
  expect(bubbles()[1]?.textContent).toBe("Test · — · —");
  await act(async () => receive(null));
  expect(bubbles()[0]?.textContent).toBe("VPS · — · —");
  await act(async () =>
    receive({ hosts: [{ id: "vps", status: "unavailable", reason: "stale" }] }),
  );
  expect(bubbles()[0]?.textContent).toBe("VPS · — · —");
  expect(bubbles()[0]?.className).toContain("bg-muted");
  expect(bubbles()[0]?.getAttribute("aria-label")).toContain("stale");
});

it("colors Mini and Laptop by their displayed swap readings", async () => {
  await using _fixture = await setupTest();
  const macs = [
    ["mini", "Mini"],
    ["home", "Laptop"],
  ] as const;
  for (const [swapMB, shownSwapMB, color] of [
    [0.3, "0.3", "emerald"],
    [100.04, "100.0", "emerald"],
    [100.05, "100.1", "yellow"],
    [200.05, "200.1", "orange"],
    [300.05, "300.1", "red"],
  ] as const) {
    await act(async () =>
      receive({
        hosts: macs.map(([id]) => ({
          id,
          status: "available",
          cpuUsagePercent: 12,
          logicalCpuCount: 8,
          occupiedMemoryBytes: 15 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
          availableMemoryBytes: 0,
          swapIoBytesPerSecond: Math.round(swapMB * 1024 ** 2),
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        })),
      }),
    );
    const reading = `${shownSwapMB} MB/s`;
    for (const [id, name] of macs) {
      const pill = container.querySelector(`[data-host-id="${id}"]`);
      expect(pill?.textContent).toBe(`${name} · 12% · ${reading}`);
      expect(pill?.className).toContain(`bg-${color}-500/`);
      expect(pill?.querySelector("[data-host-cpu]")?.className).toContain("dark:text-emerald-");
      expect(pill?.querySelector("[data-host-ram]")?.className).toContain(`dark:text-${color}-`);
      expect(pill?.getAttribute("aria-label")).toContain("RAM 0 GB available of 16 GB");
      expect(pill?.getAttribute("aria-label")).toContain(`Swap I/O ${reading}`);
    }
  }
});

it("colors CPU and RAM separately while either can raise the host background", async () => {
  await using _fixture = await setupTest();
  for (const [shownCpu, availablePercent, cpuColor, ramColor, background] of [
    [49, 60, "emerald", "emerald", "emerald"],
    [100, 35, "emerald", "emerald", "emerald"],
    [100, 34, "emerald", "yellow", "yellow"],
    [91, 24, "emerald", "orange", "orange"],
    [101, 60, "yellow", "emerald", "yellow"],
    [157, 60, "orange", "emerald", "orange"],
    [230, 60, "red", "emerald", "red"],
    [20, 9, "emerald", "red", "red"],
  ] as const) {
    await act(async () =>
      receive({
        hosts: [
          {
            id: "vps",
            status: "available",
            cpuUsagePercent: Math.min(shownCpu, 100),
            cpuDemandPercent: shownCpu,
            logicalCpuCount: 16,
            occupiedMemoryBytes: 0,
            totalMemoryBytes: 100 * 1024 ** 3,
            availableMemoryBytes: availablePercent * 1024 ** 3,
            sampledAt: vi.getMockedSystemTime()!.toISOString(),
          },
        ],
      }),
    );
    const bubble = container.querySelector('[role="img"]');
    expect(bubble?.textContent).toBe(`VPS · ${shownCpu}% · ${availablePercent} GB`);
    // Every tone has a dark-theme class of its own color; light yellow is a literal value.
    expect(bubble?.querySelector("[data-host-cpu]")?.className).toContain(`dark:text-${cpuColor}-`);
    expect(bubble?.querySelector("[data-host-ram]")?.className).toContain(`dark:text-${ramColor}-`);
    expect(bubble?.className).toContain(`bg-${background}-500/`);
  }
});

it("colors the host pill yellow or red when free storage drops below machine thresholds", async () => {
  await using _fixture = await setupTest();
  await act(async () =>
    receive({
      hosts: [
        {
          id: "vps",
          status: "available",
          cpuUsagePercent: 15,
          logicalCpuCount: 16,
          occupiedMemoryBytes: 20 * 1024 ** 3,
          totalMemoryBytes: 64 * 1024 ** 3,
          availableMemoryBytes: 44 * 1024 ** 3,
          availableStorageBytes: 40 * 1024 ** 3,
          totalStorageBytes: 1_000 * 1024 ** 3,
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        },
        {
          id: "home",
          status: "available",
          cpuUsagePercent: 15,
          logicalCpuCount: 8,
          occupiedMemoryBytes: 8 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
          availableMemoryBytes: 8 * 1024 ** 3,
          swapIoBytesPerSecond: 0,
          availableStorageBytes: 19 * 1024 ** 3,
          totalStorageBytes: 1_000 * 1024 ** 3,
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        },
      ],
    }),
  );
  const pills = container.querySelectorAll('[role="img"]');
  const vps = pills[0];
  const laptop = pills[3];
  expect(vps?.className).toContain("bg-yellow-500/8");
  expect(vps?.querySelector("[data-host-cpu]")?.className).toContain("text-emerald-");
  expect(vps?.querySelector("[data-host-ram]")?.className).toContain("text-emerald-");
  expect(laptop?.className).toContain("bg-red-500/8");
  expect(laptop?.querySelector("[data-host-cpu]")?.className).toContain("text-emerald-");
  expect(laptop?.querySelector("[data-host-ram]")?.className).toContain("text-emerald-");
});

it("clears the previous environment immediately and ignores its late sample after switching", async () => {
  await using _fixture = await setupTest();
  const sample: HostStatusSnapshot = {
    hosts: [
      {
        id: "vps",
        status: "available",
        cpuUsagePercent: 23,
        logicalCpuCount: 4,
        occupiedMemoryBytes: 12 * 1024 ** 3,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 4 * 1024 ** 3,
        sampledAt: vi.getMockedSystemTime()!.toISOString(),
      },
    ],
  };
  const oldReceive = receive;
  await act(async () => oldReceive(sample));
  expect(container.querySelector('[role="img"]')?.textContent).toBe("VPS · 23% · 4 GB");
  await act(
    async () =>
      await root.rerender(
        <TooltipProvider>
          <HostStatusIndicators environmentId={EnvironmentId.make("remote-b")} />
        </TooltipProvider>,
      ),
  );
  expect(container.querySelector('[role="img"]')?.textContent).toBe("VPS · — · —");
  await act(async () => oldReceive(sample));
  expect(container.querySelector('[role="img"]')?.textContent).toBe("VPS · — · —");
  await act(async () =>
    receive({
      hosts: [{ ...sample.hosts[0]!, id: "vps", status: "unavailable", reason: "not_configured" }],
    }),
  );
  expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain(
    "Not configured",
  );
});

it("displays overloaded CPU demand above 100% on Linux and macOS pills with Linux CPU wait detail", async () => {
  await using _fixture = await setupTest();
  await act(async () =>
    receive({
      hosts: [
        {
          id: "vps",
          status: "available",
          cpuUsagePercent: 100,
          cpuDemandPercent: 140,
          cpuWaitPercent: 44,
          logicalCpuCount: 16,
          occupiedMemoryBytes: 24 * 1024 ** 3,
          totalMemoryBytes: 64 * 1024 ** 3,
          availableMemoryBytes: 40 * 1024 ** 3,
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        },
        {
          id: "mini",
          status: "available",
          cpuUsagePercent: 88,
          cpuDemandPercent: 140,
          logicalCpuCount: 12,
          occupiedMemoryBytes: 32 * 1024 ** 3,
          totalMemoryBytes: 64 * 1024 ** 3,
          availableMemoryBytes: 32 * 1024 ** 3,
          swapIoBytesPerSecond: 0.1 * 1024 ** 2,
          sampledAt: vi.getMockedSystemTime()!.toISOString(),
        },
      ],
    }),
  );
  const pills = container.querySelectorAll('[role="img"]');
  const vps = pills[0];
  const mini = pills[2];
  expect(vps?.textContent).toBe("VPS · 140% · 40 GB");
  expect(vps?.className).toContain("bg-yellow-500/8");
  expect(vps?.querySelector("[data-host-cpu]")?.className).toContain("dark:text-yellow-");
  expect(vps?.getAttribute("aria-label")).toContain(
    "CPU 100% busy · 140% demand (+40% over 16 cores)",
  );
  expect(vps?.getAttribute("aria-label")).toContain("CPU wait 4.4s / 10s (44%)");

  expect(mini?.textContent).toBe("Mini · 140% · 0.1 MB/s");
  expect(mini?.className).toContain("bg-yellow-500/8");
  expect(mini?.querySelector("[data-host-cpu]")?.className).toContain("dark:text-yellow-");
  expect(mini?.getAttribute("aria-label")).toContain(
    "CPU 88% busy · 140% demand (+40% over 12 cores)",
  );
  expect(mini?.getAttribute("aria-label")).not.toContain("CPU wait");
});
