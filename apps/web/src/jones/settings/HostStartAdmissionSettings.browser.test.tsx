/* oxlint-disable t3code/no-mock-soup-in-tests -- the row reads live environment atoms that have no fixture layer */
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { HostStartAdmissionSettings } from "./HostStartAdmissionSettings";

const state = vi.hoisted(() => ({ snapshot: null as unknown, setMode: vi.fn() }));
vi.mock("~/components/settings/SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/SettingsScopeContext")>()),
  useSettingsScope: () => ({
    connectedEnvironments: [{ environmentId: "environment-1", label: "Laptop" }],
  }),
}));
vi.mock("~/state/environmentAtomList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environmentAtomList")>()),
  environmentAtomList: (name: string) => () =>
    Atom.make(() => [name.endsWith("snapshots") ? AsyncResult.success(state.snapshot) : true]),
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
  useAtomCommand: () => state.setMode,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettingsAvailable: () => true,
}));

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
  state.snapshot = heldLaptop;
  state.setMode.mockReset().mockResolvedValue({ _tag: "Success" });
  await using screen = await render(<HostStartAdmissionSettings />);
  await expect.element(screen.getByText(/load 130% · held \(host_load_hold\)/)).toBeVisible();

  const slow = screen.getByRole("spinbutton", { name: "Slow and resume at (% load)" });
  const apply = screen.getByRole("button", { name: "Apply custom" });
  await expect.element(slow).toHaveValue(80);
  await slow.fill("120");
  await apply.click();
  await expect.element(screen.getByText(/slow limit cannot be above/)).toBeVisible();
  expect(state.setMode).not.toHaveBeenCalled();

  await slow.fill("70");
  await screen.getByRole("combobox", { name: "When host load is high" }).click();
  await screen.getByRole("option", { name: "Record only" }).click();
  await apply.click();
  expect(state.setMode).toHaveBeenCalledWith({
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
  state.snapshot = older;
  await using screen = await render(<HostStartAdmissionSettings />);
  await expect.element(screen.getByText("macOS swap hold")).toBeVisible();
  await expect.element(screen.getByText("When host load is high")).not.toBeInTheDocument();
});
