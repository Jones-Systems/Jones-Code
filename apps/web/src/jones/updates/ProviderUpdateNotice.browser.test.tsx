/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, fakeTimers } from "../../../test/render";
import "~/index.css";
import { page, userEvent, type Locator } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderVersionAdvisory, ServerProvider } from "@t3tools/contracts/server";
import {
  collectProviderUpdateCandidates,
  type ProviderUpdateCandidate,
} from "@t3tools/client-runtime/jones/provider-updates";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createContext, useContext } from "react";
import type { useJonesProviderUpdates } from "./useProviderUpdates";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ToastProvider, toastManager } from "~/components/ui/toast";

const state = vi.hoisted(() => ({
  updates: null as ReturnType<typeof useJonesProviderUpdates> | null,
  navigate: vi.fn(),
  updateEnvironment: vi.fn(async () => []),
  updateAll: vi.fn<ReturnType<typeof useJonesProviderUpdates>["updateAll"]>(async () => []),
}));
const fleet = vi.hoisted(() => ({
  environments: [] as {
    environmentId: EnvironmentId;
    label: string;
    entry: {
      enabled: true;
      target: { _tag: "PrimaryConnectionTarget" | "BearerConnectionTarget" };
    };
    connection: { phase: "connected" };
    serverConfig?: {
      environment: { capabilities: { providerAutoUpdate?: boolean } };
      settings: { autoUpdateProviders?: boolean };
    };
  }[],
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  manageable: new Set<EnvironmentId>(),
  updateProvider: vi.fn(),
  refreshProviders: vi.fn(),
}));
const UpdatesContext = createContext<ReturnType<typeof useJonesProviderUpdates> | null>(null);
vi.mock(import("./useProviderUpdates"), () => ({
  useJonesProviderUpdates: () => useContext(UpdatesContext) ?? state.updates!,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: fleet.environments })) as never,
  useEnvironmentProviders: () => fleet.providers,
  useEnvironmentProvidersIgnoringCheckedAt: () => fleet.providers,
}));
vi.mock(import("~/state/presentation"), async (original) => ({
  ...(await original()),
  environmentPresentations: {
    presentationAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make(() => fleet.environments.find((entry) => entry.environmentId === environmentId)),
    ),
    providersByEnvironmentAtom: Atom.make(() => fleet.providers),
  } as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: () => fleet.manageable,
  readEnvironmentScope: (environmentId: EnvironmentId) => fleet.manageable.has(environmentId),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  const { serverEnvironment } = await import("~/state/server");
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options: unknown) => {
      if (command === serverEnvironment.updateProvider) return fleet.updateProvider;
      if (command === serverEnvironment.refreshProviders) return fleet.refreshProviders;
      return Reflect.apply(actual.useAtomCommand, undefined, [command, options]);
    }) as typeof actual.useAtomCommand,
  };
});
import { JonesSidebarProviderUpdatePill } from "./JonesSidebarProviderUpdatePill";
import { providerUpdateNoticeUi } from "./providerUpdateNoticeStore";
import { ProviderUpdateEnvironmentRows, ProviderUpdateNotice } from "./ProviderUpdateNotice";
import { UpdateEverythingDialog } from "~/components/sidebar/UpdateEverythingDialog";
import { JonesBuildReview } from "~/components/sidebar/SidebarUpdatePill";
import { describeUpdateEverything } from "~/components/sidebar/updateEverything.logic";

const wsl = EnvironmentId.make("ui-update-wsl");
const laptop = EnvironmentId.make("ui-update-laptop");

// Toast and dialog enter/resize/exit CSS transitions (500ms) stall Playwright actionability
// checks without testing transition duration; leave animations intact for spinner play-state checks.
async function render(
  ui: Parameters<typeof renderTest>[0],
  options?: Parameters<typeof renderTest>[1],
) {
  providerUpdateNoticeUi.resetForTests();
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(style);
  try {
    const screen = await renderTest(ui, options);
    return {
      ...screen,
      async [Symbol.asyncDispose]() {
        try {
          await screen[Symbol.asyncDispose]();
        } finally {
          providerUpdateNoticeUi.resetForTests();
          style.remove();
        }
      },
    };
  } catch (error) {
    providerUpdateNoticeUi.resetForTests();
    style.remove();
    throw error;
  }
}

let actualProviderUpdatesPromise: Promise<typeof import("./useProviderUpdates")> | undefined;
function getActualProviderUpdates() {
  return (actualProviderUpdatesPromise ??=
    vi.importActual<typeof import("./useProviderUpdates")>("./useProviderUpdates"));
}

function notice() {
  return (
    <SharedTooltipProvider>
      <ToastProvider>
        <JonesSidebarProviderUpdatePill />
        <ProviderUpdateNotice />
      </ToastProvider>
    </SharedTooltipProvider>
  );
}

function sidebarPillButton() {
  return page.elementLocator(document.querySelector("button[data-provider-update-main]")!);
}

async function openNoticeDetailsFromPill() {
  await expect
    .poll(() => document.querySelector("button[data-provider-update-main]"))
    .not.toBeNull();
  await sidebarPillButton().click();
}

function noticeWithUpdates(updates = state.updates) {
  return <UpdatesContext.Provider value={updates}>{notice()}</UpdatesContext.Provider>;
}

async function expectSuccessToExpire(success: Locator) {
  await act(() => vi.advanceTimersByTimeAsync(2_999));
  await expect.element(success).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1));
  // Base UI inspects the exit transition on the next frame. Chromium owns its completion.
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(success).not.toBeInTheDocument();
}

describe("Jones install handoff in the composed update dialog", () => {
  it("passes the exact chosen artifact from the build picker", async () => {
    const choose = vi.fn();
    const build = {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: "1".repeat(40),
      sourceTree: "a".repeat(40),
      workflow: "artifact-desktop-mac.yml",
      runId: 101,
      runAttempt: 1,
      artifactId: 201,
      artifactDigest: "sha256:" + "a".repeat(64),
      platform: "darwin",
      architecture: "arm64",
      version: "0.1.2-preview.20261106.101.1",
    } as const;
    const other = {
      ...build,
      sourceSha: "2".repeat(40),
      sourceTree: "b".repeat(40),
      runId: 100,
      artifactId: 200,
      version: "0.1.2-preview.20261106.100.1",
    };
    await using _screen = await render(
      <JonesBuildReview
        build={build}
        list={{ builds: [build, other], unavailable: false }}
        onSelect={choose}
      />,
      { router: false },
    );
    const picker = page.getByRole("combobox", { name: "Jones Code build" });
    await expect.element(picker).toHaveValue("201");
    const select = picker.element() as HTMLSelectElement;
    await act(async () => {
      select.value = "200";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(choose).toHaveBeenCalledExactlyOnceWith(other);
  });

  it.each([
    { mixed: false, label: "Jones-only" },
    { mixed: true, label: "mixed provider and Jones" },
  ])("keeps $label rows visible without starting an install", async ({ mixed }) => {
    const confirm = vi.fn();
    const updateProviders = vi.fn();
    const description = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      jonesMachines: [{ environmentId: laptop, label: "Laptop" }],
      providerMachines: mixed
        ? [
            {
              environmentId: laptop,
              label: "Laptop",
              candidates: [{ driver: ProviderDriverKind.make("codex") }],
            },
          ]
        : [],
      skipped: [],
    });
    await using _screen = await render(
      <UpdateEverythingDialog
        open
        onOpenChange={() => {}}
        {...description}
        restarts={[]}
        onConfirm={confirm}
        {...(mixed ? { onProvidersOnly: updateProviders } : {})}
      />,
      { router: false },
    );
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByRole("heading", { name: "Update 1 machine?" })).toBeVisible();
    await expect.element(dialog.getByRole("cell", { name: "Laptop", exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Install status", { exact: true })).toBeVisible();
    await expect
      .element(
        dialog.getByText("Install status after Laptop verification; every install needs review"),
      )
      .toBeVisible();
    if (mixed) {
      await expect.element(dialog.getByText("Codex", { exact: true })).toBeVisible();
      await expect.element(dialog.getByText("1 provider update", { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "Update providers only" }).click();
      expect(updateProviders).toHaveBeenCalledOnce();
    } else {
      await expect.element(dialog.getByText("Codex", { exact: true })).not.toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: "Update providers only" }))
        .not.toBeInTheDocument();
    }
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(confirm).not.toHaveBeenCalled();
  });
});
function provider(
  id: string,
  manual = false,
  versionAdvisory: Partial<ServerProviderVersionAdvisory> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: versionAdvisory.currentVersion ?? "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-26T01:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      updateCommand: manual ? null : "npm install -g @openai/codex@latest",
      canUpdate: !manual,
      checkedAt: "2026-10-26T01:00:00.000Z",
      message: "Update available.",
      ...versionAdvisory,
    },
  };
}
function updates() {
  const groups = [
    { environmentId: wsl, label: "WSL", providers: [provider("personal"), provider("work")] },
    { environmentId: laptop, label: "Laptop", providers: [provider("manual", true)] },
  ].map((group) => ({
    ...group,
    isPrimary: group.environmentId === wsl,
    isSettling: false,
    allCandidates: collectProviderUpdateCandidates(group.providers),
    availableCandidates: collectProviderUpdateCandidates(group.providers),
    candidates: collectProviderUpdateCandidates(group.providers).filter(
      (candidate) => candidate.versionAdvisory.canUpdate,
    ),
    attempt: undefined as ReturnType<typeof useJonesProviderUpdates>["groups"][number]["attempt"],
    canManage: true,
    connected: true,
  }));
  return {
    groups,
    machines: groups.filter((group) => group.candidates.length > 0),
    noticeKey: "ui-fixture",
    isAnySettling: false,
    updateAll: state.updateAll,
    updateEnvironment: state.updateEnvironment,
    attempts: new Map(),
    completed: [],
    canManage: true,
  };
}

// Match the real external store: snapshots change identity on publication.
function publishGroups(group: ReturnType<typeof useJonesProviderUpdates>["groups"][number]) {
  state.updates = {
    ...state.updates!,
    groups: state.updates!.groups.map((entry) =>
      entry.environmentId === group.environmentId ? { ...group } : entry,
    ),
  };
}

function completedRun(
  group: { environmentId: EnvironmentId; label: string },
  target: ProviderUpdateCandidate,
  status: "succeeded" | "failed" = "succeeded",
  needsRestart = false,
) {
  return {
    environmentId: group.environmentId,
    machineLabel: group.label,
    driver: target.driver,
    instanceId: target.instanceId,
    result: AsyncResult.success({
      providers: [
        {
          ...target,
          ...(needsRestart ? { installedVersion: "2.0.0" } : {}),
          updateState: {
            status,
            startedAt: target.checkedAt,
            finishedAt: target.checkedAt,
            message: needsRestart ? "Restart the provider server to use the new version." : null,
            output: null,
          },
        },
      ],
    }),
  };
}

describe("current provider update notice rows", () => {
  it("offers updates for older, opted-out, and manual-only environments", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    const configs = [
      { label: "Automatic", capabilities: { providerAutoUpdate: true }, settings: {} },
      {
        label: "Opted out",
        capabilities: { providerAutoUpdate: true },
        settings: { autoUpdateProviders: false },
      },
      { label: "Older", capabilities: {}, settings: {} },
    ];
    fleet.environments = configs.map(({ label, capabilities, settings }) => ({
      environmentId: EnvironmentId.make(label),
      label,
      entry: { enabled: true, target: { _tag: "BearerConnectionTarget" } },
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities }, settings },
    }));
    fleet.providers = new Map(
      fleet.environments.map((entry) => [
        entry.environmentId,
        entry.label === "Automatic"
          ? [provider("silent"), provider("external", true)]
          : [provider(entry.label.toLowerCase().replaceAll(" ", "-"))],
      ]),
    );
    const { useJonesProviderUpdates: useFleetUpdates } = await getActualProviderUpdates();
    function Notice() {
      return noticeWithUpdates(useFleetUpdates());
    }
    await using _screen = await render(<Notice />);
    await expect
      .element(page.getByText("Codex · external", { exact: true }))
      .not.toBeInTheDocument();
    await openNoticeDetailsFromPill();
    await expect.element(page.getByText("Codex · silent", { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText("Codex · external", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Codex · opted-out", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Codex · older", { exact: true })).toBeVisible();
  });

  it("shows silent installs in the sidebar pill, transitions to green success with sweep bar, and opens details only on click", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    const base = updates();
    const group = { ...base.groups[0]!, availableCandidates: [] };
    const stateAt = (status: "queued" | "running" | "succeeded", updateId: string) =>
      group.providers.map((entry): ServerProvider => ({
        ...entry,
        version: status === "succeeded" ? "2.0.0" : entry.version,
        updateState: {
          updateId,
          status,
          startedAt: status === "queued" ? null : entry.checkedAt,
          finishedAt: status === "succeeded" ? entry.checkedAt : null,
          message: null,
          output: null,
        },
      }));
    state.updates = {
      ...base,
      noticeKey: "",
      groups: [{ ...group, providers: stateAt("succeeded", "historical") }],
    };
    await using screen = await render(noticeWithUpdates());
    expect(document.querySelector('[data-slot="provider-update-sidebar-pill"]')).toBeNull();
    publishGroups({ ...group, providers: stateAt("queued", "one") });
    await screen.rerender(noticeWithUpdates());
    await expect
      .element(page.getByRole("button", { name: "Updating Codex", exact: true }))
      .toBeVisible();
    // Large floating toast does NOT auto-open on its own.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(
      document.querySelector('[data-slot="provider-update-sidebar-pill"] .lucide-loader-circle'),
    ).not.toBeNull();

    // Clicking the sidebar pill opens the expanded details notification (does not navigate to Settings).
    state.navigate.mockReset();
    await openNoticeDetailsFromPill();
    expect(state.navigate).not.toHaveBeenCalled();
    const installing = page.getByRole("button", {
      name: "Installing provider update…",
      exact: true,
    });
    await expect.element(installing).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(page.getByText("Codex · personal · queued", { exact: true }))
      .toBeVisible();
    const toast = installing.element().closest('[role="dialog"]');
    expect(toast).not.toBeNull();

    publishGroups({ ...group, providers: stateAt("running", "one") });
    await screen.rerender(noticeWithUpdates());
    using _timers = fakeTimers();
    publishGroups({ ...group, providers: stateAt("succeeded", "one") });
    await screen.rerender(noticeWithUpdates());

    // Both the green sidebar pill with progress bar and the already-open toast update to success.
    const successPill = page.getByRole("button", { name: "Codex updated: v2.0.0", exact: true });
    await expect.element(successPill).toBeVisible();
    expect(
      document
        .querySelector('[data-slot="provider-update-sidebar-pill"]')
        ?.getAttribute("data-tone"),
    ).toBe("success");
    expect(
      document.querySelector('[data-slot="provider-update-sidebar-pill-progress"]'),
    ).not.toBeNull();
    const success = page.getByText("Provider installed successfully", { exact: true });
    await expect.element(success).toBeVisible();
    expect(success.element().closest('[role="dialog"]')).toBe(toast);
    expect(toast?.querySelector(".lucide-circle-check.text-success")).not.toBeNull();

    // A second silent update interrupts success and returns to the spinner.
    publishGroups({ ...group, providers: stateAt("running", "two") });
    await screen.rerender(noticeWithUpdates());
    await expect.element(installing).toBeVisible();
    publishGroups({ ...group, providers: stateAt("succeeded", "two") });
    await screen.rerender(noticeWithUpdates());
    await expect.element(success).toBeVisible();
    await expectSuccessToExpire(success);
    await act(() => vi.advanceTimersByTimeAsync(180));
    await expect.element(successPill).not.toBeInTheDocument();
  });

  it("shows a reconnect failure in the sidebar pill, opens details on click, retries, and remembers pill dismissal until a new version", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    state.updateEnvironment.mockClear();
    const base = updates();
    const failed = (latestVersion: string) =>
      ({
        ...provider("personal", false, { latestVersion }),
        updateState: {
          updateId: "background-run",
          status: "failed",
          startedAt: "2026-10-26T01:00:00.000Z",
          finishedAt: "2026-10-26T01:01:00.000Z",
          message: "The provider installer refused the requested release.",
          output: null,
        },
      }) as const;
    const withFailure = (snapshot: ServerProvider) => ({
      ...base.groups[0]!,
      providers: [snapshot],
      allCandidates: collectProviderUpdateCandidates([snapshot]),
      availableCandidates: [],
    });
    state.updates = { ...base, noticeKey: "", groups: [withFailure(failed("2.0.0"))] };
    const pillButton = page.getByRole("button", { name: "Codex update failed", exact: true });
    const attention = page.getByRole("button", {
      name: "Provider updates need attention",
      exact: true,
    });
    await using screen = await render(noticeWithUpdates());
    await expect.element(pillButton).toBeVisible();
    await expect.element(attention).not.toBeInTheDocument();

    await pillButton.click();
    await expect.element(attention).toHaveAttribute("aria-expanded", "true");
    const wslRow = page.getByRole("region", { name: "Provider updates on WSL" });
    await expect
      .element(
        wslRow.getByText("The provider installer refused the requested release.", { exact: true }),
      )
      .toBeVisible();
    await wslRow.getByRole("button", { name: "Retry", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledExactlyOnceWith(wsl);

    // Closing the details toast closes only the details toast; the sidebar pill remains.
    await page.getByRole("button", { name: "Dismiss notification", exact: true }).click();
    await expect.element(attention).not.toBeInTheDocument();
    await expect.element(pillButton).toBeVisible();

    // Dismissing the sidebar pill remembers dismissal until a newer version arrives.
    await page.getByRole("button", { name: "Dismiss provider update notice", exact: true }).click();
    await expect.element(pillButton).not.toBeInTheDocument();
    publishGroups(withFailure(failed("2.0.0")));
    await screen.rerender(noticeWithUpdates());
    await expect.element(pillButton).not.toBeInTheDocument();
    publishGroups(withFailure(failed("1.9.0")));
    await screen.rerender(noticeWithUpdates());
    await expect.element(pillButton).not.toBeInTheDocument();
    publishGroups(withFailure(failed("3.0.0")));
    await screen.rerender(noticeWithUpdates());
    await expect.element(pillButton).toBeVisible();
  });

  it("omits unrelated non-failing candidates in attention details and formats unchanged issues cleanly", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    state.updateEnvironment.mockClear();
    const base = updates();
    const codexCandidate = provider("codex");
    const claudeFailed: ServerProvider = {
      ...provider("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      updateState: {
        updateId: "claude-unverified",
        status: "unchanged",
        startedAt: "2026-12-14T20:00:00.000Z",
        finishedAt: "2026-12-14T20:01:00.000Z",
        message:
          "Update command completed, but the provider cannot start: Claude Agent CLI is installed but failed to run.",
        output: null,
      },
    };
    const group = {
      ...base.groups[0]!,
      providers: [codexCandidate, claudeFailed],
      allCandidates: collectProviderUpdateCandidates([codexCandidate, claudeFailed]),
      availableCandidates: [],
    };
    state.updates = { ...base, noticeKey: "", groups: [group] };
    await using _screen = await render(noticeWithUpdates());
    const pillButton = page.getByRole("button", {
      name: "Claude update could not be verified",
      exact: true,
    });
    await expect.element(pillButton).toBeVisible();
    await pillButton.click();

    await expect
      .element(
        page.getByText("Claude · claudeAgent · update could not be verified", { exact: true }),
      )
      .toBeVisible();
    await expect.element(page.getByText("Codex · codex", { exact: true })).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledExactlyOnceWith(
      wsl,
      new Set([ProviderInstanceId.make("claudeAgent")]),
    );
  });

  it("offers fleet-wide provider updates and dispatches each instance without refreshing", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    const mini = EnvironmentId.make("provider-updates-mini");
    const vps = EnvironmentId.make("provider-updates-vps");
    const staleAdvisory = {
      status: "current",
      currentVersion: "0.117.0",
      latestVersion: "0.117.0",
    } as const;
    const wallace = provider("codex_codex_wallace", false, {
      currentVersion: "0.117.0",
      latestVersion: "0.118.0",
    });
    const malcolm = provider("codex_malcolm_codex", false, staleAdvisory);
    const codex = provider("codex", false, staleAdvisory);
    fleet.environments = [
      {
        environmentId: mini,
        label: "Mac Mini",
        entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
        connection: { phase: "connected" },
      },
      {
        environmentId: vps,
        label: "VPS",
        entry: { enabled: true, target: { _tag: "BearerConnectionTarget" } },
        connection: { phase: "connected" },
      },
    ];
    fleet.providers = new Map([
      [mini, [wallace, malcolm]],
      [vps, [codex]],
    ]);
    fleet.manageable = new Set([mini, vps]);
    fleet.refreshProviders.mockClear();
    fleet.updateProvider.mockReset();
    fleet.updateProvider.mockImplementation(async ({ environmentId }) =>
      AsyncResult.success({ providers: fleet.providers.get(environmentId) ?? [] }),
    );
    const { useJonesProviderUpdates: useFleetProviderUpdates } = await getActualProviderUpdates();
    function FleetUpdateNotice() {
      return noticeWithUpdates(useFleetProviderUpdates());
    }
    await using _screen = await render(<FleetUpdateNotice />);
    await openNoticeDetailsFromPill();

    await expect
      .element(page.getByRole("button", { name: "Provider updates available", exact: true }))
      .toBeVisible();
    const miniRow = page.getByRole("region", { name: "Provider updates on Mac Mini" });
    const vpsRow = page.getByRole("region", { name: "Provider updates on VPS" });
    await expect
      .element(miniRow.getByText("Codex · codex_codex_wallace", { exact: true }))
      .toBeVisible();
    await expect
      .element(miniRow.getByText("Codex · codex_malcolm_codex", { exact: true }))
      .toBeVisible();
    await expect.element(vpsRow.getByText("Codex · codex", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Update All", exact: true }).click();

    expect(fleet.updateProvider).toHaveBeenCalledTimes(3);
    for (const [environmentId, target] of [
      [mini, wallace],
      [mini, malcolm],
      [vps, codex],
    ] as const) {
      expect(fleet.updateProvider).toHaveBeenCalledWith({
        environmentId,
        input: { provider: target.driver, instanceId: target.instanceId },
      });
    }
    expect(fleet.refreshProviders).not.toHaveBeenCalled();
  });

  it("keeps Update All in the footer, retains progress through collapse, and permits retry", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    state.updates = { ...updates(), noticeKey: "update-all-footer" };
    state.updates.groups = state.updates.groups.slice(0, 1);
    let finish = () => {};
    const finished = new Promise<[]>((resolve) => {
      finish = () => resolve([]);
    });
    state.updateAll.mockReset();
    state.updateAll.mockReturnValueOnce(finished);
    await using screen = await render(noticeWithUpdates());
    await openNoticeDetailsFromPill();
    const all = page.getByRole("button", { name: "Update All", exact: true });
    await expect.element(all).toBeVisible();
    const footer = all.element().parentElement!;
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await expect.element(settings).toBeVisible();
    const settingsBounds = settings.element().getBoundingClientRect();
    const updateBounds = all.element().getBoundingClientRect();
    const footerBounds = footer.getBoundingClientRect();
    expect(settingsBounds.left).toBeCloseTo(footerBounds.left, 0);
    expect(updateBounds.right).toBeCloseTo(footerBounds.right, 0);
    expect(settingsBounds.top + settingsBounds.height / 2).toBeCloseTo(
      updateBounds.top + updateBounds.height / 2,
      0,
    );
    expect(document.querySelectorAll('button[data-slot="toast-action"]')).toHaveLength(1);
    for (const row of document.querySelectorAll('section[aria-label^="Provider updates on "]')) {
      expect(row.textContent).not.toContain("Settings");
    }
    await all.click();
    const pending = page.getByRole("button", { name: "Updating…", exact: true });
    await expect.element(pending).toBeDisabled();
    expect(state.updateAll).toHaveBeenCalledExactlyOnceWith({ availableOnly: true });
    const toggle = page.getByRole("button", { name: "Provider updates available", exact: true });
    await toggle.click();
    await expect.element(pending).not.toBeInTheDocument();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    const spinner = toggle.element().querySelector("svg.lucide-loader-circle");
    expect(spinner).not.toBeNull();
    await expect.element(page.elementLocator(spinner!)).toBeVisible();
    await expect.poll(() => getComputedStyle(spinner!).animationPlayState).toBe("running");
    await toggle.click();
    await expect.element(pending).toBeDisabled();
    const group = state.updates.groups[0]!;
    const runs = [
      completedRun(group, group.candidates[0]!),
      completedRun(group, group.candidates[1]!, "failed"),
    ];
    publishGroups({
      ...group,
      attempt: {
        generation: 1,
        machine: group,
        phase: "failed",
        runs,
        message: "Synthetic update failed.",
      },
    });
    state.updates = { ...state.updates!, noticeKey: "update-all-footer-failed" };
    await screen.rerender(noticeWithUpdates());
    await act(async () => {
      finish();
      await finished;
    });
    await expect.element(page.getByText("Synthetic update failed.", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Codex · personal · updated", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Codex · work · failed", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Provider updates need attention" }))
      .toBeVisible();
    state.updateEnvironment.mockClear();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledExactlyOnceWith(wsl);
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
  });

  it("dismisses a minimized notice after all environments finish cleanly and shows a new offer", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    const base = updates();
    const remoteCandidates = collectProviderUpdateCandidates([provider("remote")]);
    const remote = {
      ...base.groups[1]!,
      providers: remoteCandidates,
      candidates: remoteCandidates,
      allCandidates: remoteCandidates,
    };
    const local = base.groups[0]!;
    const groups = [local, remote];
    const { promise, resolve } = Promise.withResolvers<ReturnType<typeof completedRun>[]>();
    state.updateAll.mockReset();
    state.updateAll.mockReturnValueOnce(promise);
    state.updates = { ...base, groups, machines: groups, noticeKey: "clean-completion" };
    await using screen = await render(noticeWithUpdates());
    await openNoticeDetailsFromPill();

    await page.getByRole("button", { name: "Update All", exact: true }).click();
    const toggle = page.getByRole("button", { name: "Provider updates available", exact: true });
    await toggle.click();
    for (const group of groups) {
      publishGroups({
        ...group,
        attempt: {
          generation: 1,
          machine: group,
          phase: "running",
          runs: [],
          message: "Updating providers…",
        },
      });
    }
    await screen.rerender(noticeWithUpdates());
    const installing = page.getByRole("button", {
      name: "Installing provider updates…",
      exact: true,
    });
    await expect.element(installing).toHaveAttribute("aria-expanded", "false");
    const localRuns = local.candidates.map((target) => completedRun(local, target));
    publishGroups({
      ...local,
      attempt: {
        generation: 1,
        machine: local,
        phase: "succeeded",
        runs: localRuns,
        message: "Providers updated.",
      },
    });
    await screen.rerender(noticeWithUpdates());
    await expect
      .element(page.getByRole("button", { name: "Installing provider update…", exact: true }))
      .toBeVisible();

    const remoteRuns = remote.candidates.map((target) => completedRun(remote, target));
    await act(async () => {
      publishGroups({
        ...remote,
        attempt: {
          generation: 1,
          machine: remote,
          phase: "succeeded",
          runs: remoteRuns,
          message: "Providers updated.",
        },
      });
      resolve([...localRuns, ...remoteRuns]);
    });
    state.updates = { ...state.updates!, noticeKey: "" };
    {
      using _timers = fakeTimers();
      await screen.rerender(noticeWithUpdates());
      const success = page.getByText("Providers installed successfully", { exact: true });
      await expect.element(success).toBeVisible();
      await screen.rerender(noticeWithUpdates());
      await expect.element(toggle).not.toBeInTheDocument();
      await expectSuccessToExpire(success);
    }

    const offered = collectProviderUpdateCandidates([provider("new")]);
    publishGroups({
      ...state.updates.groups[0]!,
      allCandidates: offered,
      availableCandidates: offered,
      candidates: offered,
    });
    state.updates = { ...state.updates, noticeKey: "new-offer" };
    await screen.rerender(noticeWithUpdates());
    await expect
      .element(page.getByRole("button", { name: "Codex update available", exact: true }))
      .toBeVisible();
    await openNoticeDetailsFromPill();
    await expect.element(toggle).toBeVisible();
    await expect.element(page.getByText("Codex · new", { exact: true })).toBeVisible();
  });

  it("keeps the notice open when a successful update needs a provider restart", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    const base = updates();
    const candidates = collectProviderUpdateCandidates([
      { ...provider("opencode"), driver: ProviderDriverKind.make("opencode") },
    ]);
    const group = {
      ...base.groups[0]!,
      candidates,
      allCandidates: candidates,
      providers: candidates,
    };
    state.updates = { ...base, groups: [group], machines: [group], noticeKey: "restart-required" };
    const { promise, resolve } = Promise.withResolvers<ReturnType<typeof completedRun>[]>();
    state.updateAll.mockReset();
    state.updateAll.mockReturnValueOnce(promise);
    await using screen = await render(noticeWithUpdates());
    await openNoticeDetailsFromPill();
    await page.getByRole("button", { name: "Update All", exact: true }).click();
    const runs = [completedRun(group, candidates[0]!, "succeeded", true)];
    await act(async () => {
      publishGroups({
        ...group,
        allCandidates: [],
        candidates: [],
        attempt: { generation: 1, machine: group, phase: "succeeded", runs, message: "Updated." },
      });
      state.updates = { ...state.updates!, noticeKey: "" };
      resolve(runs);
    });
    await screen.rerender(noticeWithUpdates());
    await expect
      .element(page.getByText(/Restart the provider server to use the new version/))
      .toBeVisible();
    await expect
      .element(page.getByText("Review provider settings for manual update instructions."))
      .not.toBeInTheDocument();
  });

  it.each(["manual", "disconnected", "permission", "running"])(
    "disables the footer bulk action for %s updates while preserving Settings",
    async (reason) => {
      localStorage.removeItem("t3code:provider-update-dismissals:v1");
      state.updates = { ...updates(), noticeKey: `update-all-${reason}` };
      state.updates.machines = [];
      if (reason === "manual") state.updates.groups = state.updates.groups.slice(1);
      if (reason === "disconnected") {
        state.updates.groups = state.updates.groups.map((group) => ({
          ...group,
          connected: false,
          candidates: [],
        }));
      }
      if (reason === "permission") {
        state.updates.canManage = false;
        state.updates.groups = state.updates.groups.map((group) => ({
          ...group,
          canManage: false,
        }));
      }
      if (reason === "running") {
        state.updates.machines = updates().machines;
        const group = state.updates.groups[0]!;
        publishGroups({
          ...group,
          attempt: {
            generation: 1,
            machine: group,
            phase: "running",
            runs: [],
            message: "Updating providers…",
          },
        });
      }
      state.navigate.mockReset();
      await using _screen = await render(notice());
      await openNoticeDetailsFromPill();
      await expect
        .element(
          page.getByRole("button", {
            name: reason === "running" ? "Updating…" : "Update All",
            exact: true,
          }),
        )
        .toBeDisabled();
      await page.elementLocator(document.querySelector('[data-slot="toast-action"]')!).click();
      expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/providers" });
      localStorage.removeItem("t3code:provider-update-dismissals:v1");
    },
  );

  it("collapses devices independently and keeps update and retry actions available", async () => {
    state.updates = updates();
    state.updateEnvironment.mockClear();
    state.navigate.mockReset();
    await using screen = await render(<ProviderUpdateEnvironmentRows />, { router: false });
    const toggle = page.getByRole("button", { name: "Provider updates on WSL", exact: true });
    const row = page.getByRole("region", { name: "Provider updates on WSL", exact: true });
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Codex · personal", { exact: true })).not.toBeVisible();
    await expect.element(page.getByText("Codex · manual", { exact: true })).toBeVisible();
    await expect
      .element(row.getByRole("button", { name: "Settings", exact: true }))
      .not.toBeInTheDocument();
    await row.getByRole("button", { name: "Update", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledWith(wsl);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    const group = state.updates.groups[0]!;
    publishGroups({
      ...group,
      attempt: {
        generation: 1,
        machine: group,
        phase: "failed",
        runs: [],
        message: "Long diagnostic that should stay hidden when this device is collapsed.",
      },
    });
    await screen.rerender(<ProviderUpdateEnvironmentRows />);
    await expect.element(row.getByRole("status")).toHaveTextContent("Update needs attention");
    await expect
      .element(
        row.getByText("Long diagnostic that should stay hidden when this device is collapsed."),
      )
      .not.toBeVisible();
    await row.getByRole("button", { name: "Retry", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledTimes(2);
    toggle.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(
        row.getByText("Long diagnostic that should stay hidden when this device is collapsed."),
      )
      .toBeVisible();
    await expect
      .element(row.getByRole("button", { name: "Settings", exact: true }))
      .not.toBeInTheDocument();
  });

  it("fully collapses the toast while retaining device choices through progress and refreshed targets", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    state.updates = { ...updates(), noticeKey: "collapse-first" };
    await using screen = await render(notice());
    await openNoticeDetailsFromPill();
    const toggle = page.getByRole("button", { name: "Provider updates available", exact: true });
    const device = page.getByRole("button", { name: "Provider updates on WSL", exact: true });
    await expect.element(toggle).toBeVisible();
    await device.click();
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(device).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Settings", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Dismiss notification", exact: true }))
      .toBeVisible();
    const group = state.updates.groups[0]!;
    publishGroups({
      ...group,
      attempt: {
        generation: 1,
        machine: group,
        phase: "running",
        runs: [],
        message: "Updating providers…",
      },
    });
    await screen.rerender(notice());
    const installing = page.getByRole("button", {
      name: "Installing provider updates…",
      exact: true,
    });
    await expect.element(installing).toHaveAttribute("aria-expanded", "false");
    publishGroups({
      ...group,
      providers: [...group.providers],
      attempt: {
        generation: 1,
        machine: group,
        phase: "running",
        runs: [],
        message: "Synthetic update in progress",
      },
    });
    state.updates = { ...state.updates!, noticeKey: "collapse-refreshed" };
    await screen.rerender(notice());
    await expect.element(installing).toHaveAttribute("aria-expanded", "false");
    installing.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(installing).toHaveAttribute("aria-expanded", "true");
    await expect.element(device).toHaveAttribute("aria-expanded", "false");
    const row = page.getByRole("region", { name: "Provider updates on WSL", exact: true });
    await expect
      .element(row.getByRole("status", { name: "", exact: true }))
      .toHaveTextContent("0/2 provider updates finished");
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
  });

  it("keeps a single-device notice collapsible and preserves its global Settings action", async () => {
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
    state.updates = updates();
    state.updates.groups = state.updates.groups.slice(0, 1);
    state.updates.noticeKey = "collapse-primary";
    state.navigate.mockReset();
    await using _screen = await render(notice());
    await openNoticeDetailsFromPill();
    const toggle = page.getByRole("button", { name: "Provider updates available", exact: true });
    await toggle.click();
    await expect.element(page.getByText("Codex · personal", { exact: true })).not.toBeVisible();
    await toggle.click();
    await page.elementLocator(document.querySelector('[data-slot="toast-action"]')!).click();
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/providers" });
    localStorage.removeItem("t3code:provider-update-dismissals:v1");
  });

  it("gives each new settling period its own grace timer and retires the old timer", async () => {
    using _timers = fakeTimers();
    using addToast = vi.spyOn(toastManager, "add").mockReturnValue("provider-update-toast");
    state.updates = { ...updates(), noticeKey: "grace-first", isAnySettling: true };
    {
      await using screen = await render(<ProviderUpdateNotice />, { router: false });
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(providerUpdateNoticeUi.getSnapshot().pill).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(providerUpdateNoticeUi.getSnapshot().pill?.phase).toBe("available");

      state.updates = { ...state.updates!, noticeKey: "", isAnySettling: false };
      await screen.rerender(<ProviderUpdateNotice />);
      expect(providerUpdateNoticeUi.getSnapshot().pill).toBeNull();
      state.updates = { ...state.updates!, noticeKey: "grace-second", isAnySettling: true };
      await screen.rerender(<ProviderUpdateNotice />);
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(providerUpdateNoticeUi.getSnapshot().pill).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(providerUpdateNoticeUi.getSnapshot().pill?.phase).toBe("available");

      state.updates = { ...state.updates!, noticeKey: "", isAnySettling: false };
      await screen.rerender(<ProviderUpdateNotice />);
      state.updates = { ...state.updates!, noticeKey: "grace-cancelled", isAnySettling: true };
      await screen.rerender(<ProviderUpdateNotice />);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      state.updates = { ...state.updates!, noticeKey: "", isAnySettling: false };
      await screen.rerender(<ProviderUpdateNotice />);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(providerUpdateNoticeUi.getSnapshot().pill).toBeNull();
      // Settling never auto-opens the details toast without a click.
      expect(addToast).not.toHaveBeenCalled();
    }
    expect(providerUpdateNoticeUi.getSnapshot().pill).toBeNull();
  });

  it.each(["instance", "version"])(
    "resurfaces current %s targets after a completed attempt while preserving active capture",
    async (change) => {
      state.updates = updates();
      state.updates.groups = state.updates.groups.slice(0, 1);
      const group = state.updates.groups[0]!;
      const personal = collectProviderUpdateCandidates([provider("personal")]);
      group.candidates = personal;
      group.allCandidates = personal;
      group.attempt = {
        generation: 1,
        machine: { environmentId: wsl, label: "WSL", candidates: personal },
        phase: "succeeded",
        message: "Personal completed",
        runs: [],
      };
      await using screen = await render(<ProviderUpdateEnvironmentRows />, { router: false });
      await expect.element(page.getByText("Personal completed", { exact: true })).toBeVisible();
      const baseProvider = provider(change === "instance" ? "work" : "personal");
      const offered = {
        ...baseProvider,
        versionAdvisory: { ...baseProvider.versionAdvisory!, latestVersion: "3.0.0" },
      };
      group.allCandidates = collectProviderUpdateCandidates([offered]);
      group.candidates = group.allCandidates;
      publishGroups(group);
      await screen.rerender(<ProviderUpdateEnvironmentRows />);
      await expect
        .element(page.getByText("Personal completed", { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByText(`Codex · ${offered.instanceId}`, { exact: true }))
        .toBeVisible();
      state.updateEnvironment.mockClear();
      await page.getByRole("button", { name: "Update", exact: true }).click();
      expect(state.updateEnvironment).toHaveBeenCalledWith(wsl);
      expect(
        group.candidates.map((candidate) => [
          candidate.instanceId,
          candidate.versionAdvisory.latestVersion,
        ]),
      ).toEqual([[offered.instanceId, "3.0.0"]]);
      group.attempt = { ...group.attempt!, phase: "running" };
      publishGroups(group);
      await screen.rerender(<ProviderUpdateEnvironmentRows />);
      await expect
        .element(page.getByText("Codex · personal · updating", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Loading", exact: true }))
        .toBeDisabled();
    },
  );

  it("groups every instance, exposes manual instructions, and retains retry and diagnostic feedback", async () => {
    state.navigate.mockReset();
    state.updateEnvironment.mockClear();
    state.updates = updates();
    await using screen = await render(<ProviderUpdateEnvironmentRows />, { router: false });
    await expect
      .element(page.getByRole("region", { name: "Provider updates on WSL" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Provider updates on Laptop" }))
      .toBeVisible();
    await expect.element(page.getByText("Codex · personal", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Codex · work", { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Update manually with the app or tool that installed this provider. Review provider settings for details.",
        ),
      )
      .toBeVisible();
    const laptopRow = page.getByRole("region", { name: "Provider updates on Laptop" });
    await expect
      .element(laptopRow.getByText("Review provider settings for manual update instructions."))
      .toBeVisible();
    const wslRow = page.getByRole("region", { name: "Provider updates on WSL" });
    await wslRow.getByRole("button", { name: "Update", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledWith(wsl);
    await expect
      .element(wslRow.getByRole("button", { name: "Settings", exact: true }))
      .not.toBeInTheDocument();
    const group = state.updates.groups[0]!;
    group.attempt = {
      generation: 1,
      machine: group,
      phase: "unchanged",
      message: "Provider update could not be verified.",
      runs: group.candidates.map((target) => ({
        environmentId: wsl,
        machineLabel: "WSL",
        driver: target.driver,
        instanceId: target.instanceId,
        result: AsyncResult.success({
          providers: [
            {
              ...target,
              updateState: {
                status: "unchanged",
                startedAt: target.checkedAt,
                finishedAt: target.checkedAt,
                message: "Installed version could not be verified.",
                output: null,
              },
            },
          ],
        }),
      })),
    };
    await act(async () => {
      publishGroups(group);
      await screen.rerender(<ProviderUpdateEnvironmentRows />);
    });
    await expect
      .element(wslRow.getByRole("status"))
      .toHaveTextContent("Provider update could not be verified.");
    await expect
      .element(page.getByText("Codex · personal · update could not be verified", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Codex · work · update could not be verified", { exact: true }))
      .toBeVisible();
    await wslRow.getByRole("button", { name: "Retry", exact: true }).click();
    expect(state.updateEnvironment).toHaveBeenCalledTimes(2);
    group.connected = false;
    await act(async () => {
      publishGroups(group);
      await screen.rerender(<ProviderUpdateEnvironmentRows />);
    });
    await expect.element(wslRow.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
    await expect
      .element(wslRow.getByText("Connect this environment before updating providers."))
      .toBeVisible();
  });
});
