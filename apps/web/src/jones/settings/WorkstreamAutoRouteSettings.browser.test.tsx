/* oxlint-disable t3code/no-mock-soup-in-tests -- the rows read live settings and environment atoms that have no fixture layer */
import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import type { UnattendedUpdatesSettings } from "@t3tools/contracts/jones/unattendedUpdates";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { ThreadNow } from "~/components/chat/ThreadNow";
import { useRunStartHoldNow } from "../hostAdmission/useRunStartHoldNow";
import { UnattendedUpdatesRow } from "../unattendedUpdates/UnattendedUpdatesRow";
import { HostStartAdmissionSettings } from "./HostStartAdmissionSettings";
import { WorkstreamAutoRouteSettings } from "./WorkstreamAutoRouteSettings";

const state = vi.hoisted(() => ({
  enabled: true,
  unattendedUpdates: {} as unknown,
  supported: true,
  update: vi.fn(),
}));
const hostStart = vi.hoisted(() => ({ snapshot: null as unknown, setMode: vi.fn() }));
vi.mock("~/components/settings/useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/useScopedSettings")>()),
  useScopedSettings: (select: (settings: unknown) => unknown) =>
    select({
      workstreamAutoRouteEnabled: state.enabled,
      unattendedUpdates: state.unattendedUpdates,
    }),
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));

vi.mock("~/components/settings/SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/SettingsScopeContext")>()),
  useSettingsScope: () => ({
    connectedEnvironments: [
      {
        environmentId: "environment-1",
        label: "Laptop",
        serverConfig: { environment: { capabilities: { unattendedUpdates: state.supported } } },
      },
    ],
  }),
}));
vi.mock("~/state/environmentAtomList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environmentAtomList")>()),
  environmentAtomList: (name: string) => () =>
    Atom.make(() => [name.endsWith("snapshots") ? AsyncResult.success(hostStart.snapshot) : true]),
}));
vi.mock("~/state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/server")>();
  // Each run is its own read. Only `run:held` is held, though the host is held for both.
  const answerFor = Atom.family((runId: string | undefined) =>
    Atom.make(() => {
      const snapshot = hostStart.snapshot as HostStartAdmissionSnapshot;
      const runHold = runId === "run:held" ? { ...snapshot, state: "held" } : null;
      return runId === undefined ? null : AsyncResult.success({ ...snapshot, runHold });
    }),
  );
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      hostStartAdmission: ({ input }: { input: { runId?: string } }) => answerFor(input.runId),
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

function StartingThread(props: { readonly run: string; readonly stopped?: boolean }) {
  const hold = useRunStartHoldNow({
    environmentId: EnvironmentId.make("environment-1"),
    run: { runId: RunId.make(props.run), status: props.stopped ? "interrupted" : "starting" },
    capabilities: { runStartHold: true },
  });
  return (
    <section aria-label={props.run}>
      <ThreadNow attention={null} work={hold} goal={null} />
    </section>
  );
}

it("names the host's hold only on the held run, until that run stops", async () => {
  hostStart.snapshot = { ...heldLaptop, hostLoad: { ...heldLaptop.hostLoad, memoryHeld: true } };
  const threads = (stopped: boolean) => (
    <>
      <StartingThread run="run:held" stopped={stopped} />
      <StartingThread run="run:other" />
    </>
  );
  await using screen = await render(threads(false));
  const held = screen.getByRole("region", { name: "run:held" });
  await expect.element(held).toHaveTextContent("Waiting for host memory pressure to clear");
  await expect.element(screen.getByRole("region", { name: "run:other" })).toBeEmptyDOMElement();
  await screen.rerender(threads(true));
  await expect.element(held).toBeEmptyDOMElement();
});

const overnight = "Install updates overnight";
const overnightReset = "Reset overnight installs to default";
const overnightOff: UnattendedUpdatesSettings = DEFAULT_SERVER_SETTINGS.unattendedUpdates;
const overnightOn: UnattendedUpdatesSettings = {
  enabled: true,
  windowStart: "01:00",
  windowEnd: "05:00",
  timeZone: "America/Detroit",
};

const setOvernight = (saved: UnattendedUpdatesSettings, supported = true) => {
  state.unattendedUpdates = saved;
  state.supported = supported;
  state.update.mockClear();
};

it("starts off with no window to fill in, and turns on with this browser's time zone", async () => {
  setOvernight(overnightOff);
  await using screen = await render(<UnattendedUpdatesRow />);
  const toggle = screen.getByRole("switch", { name: overnight });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(screen.getByLabelText("Time zone")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: overnightReset }))
    .not.toBeInTheDocument();
  await toggle.click();
  expect(state.update).toHaveBeenCalledWith({
    unattendedUpdates: {
      enabled: true,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

it("keeps a chosen time zone when it is turned off, and resets everything together", async () => {
  setOvernight(overnightOn);
  await using screen = await render(<UnattendedUpdatesRow />);
  await screen.getByRole("switch", { name: overnight }).click();
  expect(state.update).toHaveBeenLastCalledWith({ unattendedUpdates: { enabled: false } });
  await screen.getByRole("button", { name: overnightReset }).click();
  expect(state.update).toHaveBeenLastCalledWith({
    unattendedUpdates: overnightOff,
  });
});

it("saves one changed field and refuses an unknown time zone", async () => {
  setOvernight(overnightOn);
  await using screen = await render(<UnattendedUpdatesRow />);
  await screen.getByLabelText("Until").fill("04:30");
  const zone = screen.getByLabelText("Time zone");
  await zone.fill("Mars/Olympus");
  expect(state.update).toHaveBeenCalledWith({ unattendedUpdates: { windowEnd: "04:30" } });
  await screen.getByLabelText("From").click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(state.update).toHaveBeenCalledOnce();
  await zone.fill("Europe/Berlin");
  await screen.getByLabelText("From").click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(state.update).toHaveBeenLastCalledWith({
    unattendedUpdates: { timeZone: "Europe/Berlin" },
  });
});

it("cannot be turned on for a server that does not support it", async () => {
  setOvernight(overnightOff, false);
  await using screen = await render(<UnattendedUpdatesRow />);
  await expect.element(screen.getByRole("switch", { name: overnight })).toBeDisabled();
});
