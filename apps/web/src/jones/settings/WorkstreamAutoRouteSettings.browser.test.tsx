/* oxlint-disable t3code/no-mock-soup-in-tests -- the rows read live settings and environment atoms that have no fixture layer */
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { HostStartAdmissionSettings } from "./HostStartAdmissionSettings";
import { WorkstreamAutoRouteSettings } from "./WorkstreamAutoRouteSettings";

const state = vi.hoisted(() => ({ enabled: true, update: vi.fn() }));
const hostStart = vi.hoisted(() => ({ snapshot: null as unknown, setMode: vi.fn() }));
vi.mock("~/components/settings/useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/useScopedSettings")>()),
  useScopedSettings: (select: (settings: { workstreamAutoRouteEnabled: boolean }) => unknown) =>
    select({ workstreamAutoRouteEnabled: state.enabled }),
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));

vi.mock("~/components/settings/SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/SettingsScopeContext")>()),
  useSettingsScope: () => ({
    connectedEnvironments: [{ environmentId: "environment-1", label: "Laptop" }],
  }),
}));
vi.mock("~/state/environmentAtomList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environmentAtomList")>()),
  environmentAtomList: (name: string) => () =>
    Atom.make(() => [name.endsWith("snapshots") ? AsyncResult.success(hostStart.snapshot) : true]),
}));
vi.mock("~/state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/server")>();
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      hostStartAdmission: () => Atom.make(null),
    },
  };
});
vi.mock("~/state/use-atom-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/use-atom-command")>()),
  useAtomCommand: () => hostStart.setMode,
}));
// A writable primary environment, so the server-scoped row is interactive.
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettingsAvailable: () => true,
}));

const name = "Assign queued prompts to a Workstream automatically";

it("defaults on and writes the off value", async () => {
  expect(DEFAULT_SERVER_SETTINGS.workstreamAutoRouteEnabled).toBe(true);
  state.enabled = true;
  state.update.mockClear();
  await using screen = await render(<WorkstreamAutoRouteSettings />);
  const toggle = screen.getByRole("switch", { name });
  await expect.element(toggle).toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Reset Workstream routing to default" }))
    .not.toBeInTheDocument();
  await toggle.click();
  expect(state.update).toHaveBeenCalledWith({ workstreamAutoRouteEnabled: false });
});

it("offers reset to the default when switched off", async () => {
  state.enabled = false;
  state.update.mockClear();
  await using screen = await render(<WorkstreamAutoRouteSettings />);
  await expect.element(screen.getByRole("switch", { name })).not.toBeChecked();
  await screen.getByRole("button", { name: "Reset Workstream routing to default" }).click();
  expect(state.update).toHaveBeenCalledWith({ workstreamAutoRouteEnabled: true });
});

const heldLaptop: HostStartAdmissionSnapshot = {
  profile: "macos_laptop",
  mode: "custom",
  custom: {},
  batchCap: 4,
  batchUsed: 0,
  cooldownMs: 10_000,
  state: "held",
  holdReason: "batch_cooldown",
  detail: null,
  nextEligibleAt: "2026-12-25T06:00:30.000Z",
  queueDepth: 2,
  swapHoldEnabled: true,
  swapThresholdMiBPerSec: 150,
  hostLoad: {
    mode: "enforce",
    held: true,
    slowPercent: 80,
    holdPercent: 100,
    loadPercent: 130,
    logicalCpus: 10,
    cpuBusyPercent: 96,
  },
};

it("edits the load hold without dropping the swap threshold", async () => {
  hostStart.snapshot = heldLaptop;
  hostStart.setMode.mockReset().mockResolvedValue({ _tag: "Success" });
  await using screen = await render(<HostStartAdmissionSettings />);
  await expect.element(screen.getByText(/load 130% · held \(host_load_hold\)/)).toBeVisible();

  const slow = screen.getByRole("spinbutton", { name: "Slow and resume at (% load)" });
  const apply = screen.getByRole("button", { name: "Apply custom" });
  await expect.element(slow).toHaveValue(80);
  await slow.fill("120");
  await apply.click();
  await expect.element(screen.getByText(/slow limit cannot be above/)).toBeVisible();
  expect(hostStart.setMode).not.toHaveBeenCalled();

  await slow.fill("70");
  await screen.getByRole("combobox", { name: "When host load is high" }).click();
  await screen.getByRole("option", { name: "Record only" }).click();
  await apply.click();
  expect(hostStart.setMode).toHaveBeenCalledWith({
    environmentId: "environment-1",
    input: {
      mode: "custom",
      custom: {
        batchCap: 4,
        cooldownMs: 10_000,
        swapHoldEnabled: true,
        swapThresholdMiBPerSec: 150,
        loadHoldMode: "record",
        loadSlowPercent: 70,
        loadHoldPercent: 100,
      },
    },
  });
});

it("hides the load limits for a server that cannot measure load", async () => {
  const { hostLoad: _hostLoad, ...older } = heldLaptop;
  hostStart.snapshot = older;
  await using screen = await render(<HostStartAdmissionSettings />);
  await expect.element(screen.getByText("macOS swap hold")).toBeVisible();
  await expect.element(screen.getByText("When host load is high")).not.toBeInTheDocument();
});
