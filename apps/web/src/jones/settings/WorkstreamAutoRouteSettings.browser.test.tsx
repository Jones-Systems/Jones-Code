/* oxlint-disable t3code/no-mock-soup-in-tests -- the rows read live settings and environment atoms that have no fixture layer */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import { DispatcherModelSettings } from "../dispatcher/DispatcherModelSettings";
import { HostStartAdmissionSettings } from "./HostStartAdmissionSettings";
import { WorkstreamAutoRouteSettings } from "./WorkstreamAutoRouteSettings";

const environmentId = EnvironmentId.make("host");
const codex = ProviderInstanceId.make("codex");
const saved: ModelSelection = {
  instanceId: codex,
  model: "gpt-test",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-test",
      name: "GPT-Test",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            role: "reasoning",
            currentValue: "medium",
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      }),
    },
  ],
};
const state = vi.hoisted(() => ({
  enabled: true,
  saved: null as ModelSelection | null,
  update: vi.fn(),
}));
const hostStart = vi.hoisted(() => ({ snapshot: null as unknown, setMode: vi.fn() }));
vi.mock("~/components/settings/useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/useScopedSettings")>()),
  useScopedSettings: (select?: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      workstreamAutoRouteEnabled: state.enabled,
      dispatcherDefaultModelSelection: state.saved,
    };
    return select ? select(settings) : settings;
  },
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));

vi.mock("~/components/settings/SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/SettingsScopeContext")>()),
  // Built per call: the module mock loads before this file's constants exist.
  useSettingsScope: () => {
    const target = {
      environmentId,
      label: "Host",
      projectId: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    };
    return {
      target,
      targets: [target],
      connectedEnvironments: [{ environmentId: "environment-1", label: "Laptop" }],
    };
  },
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map([[environmentId, [provider]]]),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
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

const resetDispatcher = { name: "Reset Dispatcher model to default" };

it("shows that new Dispatchers copy the previous one, then saves a model with its effort", async () => {
  state.saved = null;
  state.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  await expect.element(screen.getByRole("button", resetDispatcher)).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Same as previous", exact: true }).click();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("option", { name: /GPT-Test/ }).click();
  await page.getByRole("radio", { name: "High", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    dispatcherDefaultModelSelection: saved,
  });
});

it("shows the saved model and effort, and resets to copying the previous Dispatcher", async () => {
  state.saved = saved;
  state.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  const trigger = screen.getByTestId("provider-model-picker");
  await expect.element(trigger.getByText("High", { exact: true })).toBeVisible();
  await screen.getByRole("button", resetDispatcher).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({ dispatcherDefaultModelSelection: null });
});
