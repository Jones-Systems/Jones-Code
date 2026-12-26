import { act, render, type Screen } from "../../../test/render";
import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstallCopiesStatus } from "@t3tools/contracts/jones/installCopies";
import { DEFAULT_SERVER_SETTINGS, type StorageCleanupReport } from "@t3tools/contracts/settings";
import { type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OldDatabaseCopies } from "~/jones/settings/OldDatabaseCopies";
import { describeOldDatabaseCopies } from "~/jones/settings/oldDatabaseCopiesText";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{ environmentId: string; settings: typeof DEFAULT_SERVER_SETTINGS }>,
  scopeListeners: new Set<() => void>(),
  disconnectedIds: [] as string[],
  deniedIds: [] as string[],
  run: vi.fn(),
  update: vi.fn(),
  report: null as StorageCleanupReport | null,
  reports: {} as Record<string, StorageCleanupReport>,
  /** The real report subscription stays open, so its values arrive `waiting`. */
  reportWaiting: false,
  installRetentionSupported: true,
  retirementSupported: false,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const report = Atom.family((environmentId: string) =>
    Atom.make(() => ({
      _tag: "Success",
      value: state.reports[environmentId] ?? state.report,
      waiting: state.reportWaiting,
    })),
  );
  const allowed = Atom.family((environmentId: string) =>
    Atom.make(() => !state.deniedIds.includes(environmentId)),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      storageCleanupReport: (({ environmentId }: { environmentId: string }) =>
        report(environmentId)) as never,
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: (environmentId: EnvironmentId | null) => allowed(environmentId ?? ""),
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const { selectScopedSettingsEnvironments } = await import("./scopedSettings");
  const subscribe = (listener: () => void) => {
    state.scopeListeners.add(listener);
    return () => state.scopeListeners.delete(listener);
  };
  return {
    ...(await original()),
    useSettingsScope: (() => {
      const targets = useSyncExternalStore(subscribe, () => state.targets);
      const environments = targets.map(({ environmentId, settings }) => ({
        environmentId: environmentId as EnvironmentId,
        label: environmentId,
        connection: {
          phase: state.disconnectedIds.includes(environmentId)
            ? ("reconnecting" as const)
            : ("connected" as const),
        },
        serverConfig: {
          settings,
          environment: {
            capabilities: {
              storageCleanup: true,
              installRetention: state.installRetentionSupported,
              storageCleanupRun: true,
              settledWorktreeCleanup: true,
              settledWorktreeRetirement: state.retirementSupported,
            },
          },
        },
      }));
      const scope = {
        kind: "all" as const,
        label: "All machines",
        members: [],
        environmentIds: environments.map(({ environmentId }) => environmentId),
      };
      const selected = selectScopedSettingsEnvironments(scope, environments, null);
      return {
        scope,
        ...selected,
        targets: targets.filter(
          ({ environmentId }) => !state.disconnectedIds.includes(environmentId),
        ),
        target: null,
      };
    }) as never,
  };
});
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old browser artifacts" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});

import { CleanupResults } from "../../jones/storageCleanupResults/CleanupResults";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

import { AppRouteModal } from "../AppRouteModal";
import { StorageCleanupSections } from "./StorageSettings";
import { serverEnvironment } from "../../state/server";

function setup() {
  state.installRetentionSupported = true;
  state.retirementSupported = false;
  state.disconnectedIds = [];
  state.deniedIds = [];
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      installRetention: "propose",
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeSettledScope: "branch-retained",
      worktreeCoveredDiscard: [],
      worktreeRegenerableDiscard: true,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
  }));
  state.report = null;
  state.reports = {};
  state.reportWaiting = false;
  state.run.mockReset();
  state.update.mockReset();
}

const panel = () => (
  <RegistryProvider>
    <StorageCleanupSections />
  </RegistryProvider>
);

const rule = "Delete old browser artifacts";
const ruleSwitch = (screen: Screen) => screen.getByRole("switch", { name: rule });
const daysInput = (screen: Screen) => screen.getByLabelText(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};
function setRetentionValues(
  artifactDays: ReadonlyArray<number | null>,
  logDays: ReadonlyArray<number | null> = artifactDays.map(() => null),
  environmentIds: readonly string[] = ["env-a", "env-b"],
) {
  state.targets = artifactDays.map((browserArtifactsAfterDays, index) => ({
    environmentId: environmentIds[index]!,
    settings: {
      ...state.settings,
      storageCleanup: {
        ...state.settings.storageCleanup,
        browserArtifactsAfterDays,
        logsAfterDays: logDays[index]!,
      },
    },
  }));
  state.settings = state.targets[0]?.settings ?? state.settings;
}

it.each([
  { locale: "en", one: "day", other: "days" },
  { locale: "de", one: "Tag", other: "Tage" },
])(
  "labels retention ages of 1 and 8 as $one and $other in $locale",
  async ({ locale, one, other }) => {
    setup();
    setRetentionValues([1], [8]);
    await using screen = await render(panel(), { locale });

    const unitBesideAge = (age: string) =>
      Array.from(screen.container.querySelectorAll("input")).find((input) => input.value === age)
        ?.nextElementSibling?.textContent;
    await expect.poll(() => unitBesideAge("1")).toBe(one);
    expect(unitBesideAge("8")).toBe(other);
  },
);

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toHaveFocus();

  await userEvent.fill(daysInput(screen), "30");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(daysInput(screen)).toHaveFocus();
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("saves an untouched first age when focus leaves the row, not when the window loses focus", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();

  // The browser sends this while the field stays the document's active element.
  await act(() =>
    daysInput(screen)
      .element()
      .dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
  );
  await expect.element(ruleSwitch(screen)).toBeChecked();
  expect(state.update).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("heading", { name: rule }));
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("discards an unsaved edit to a saved retention age on Escape without closing Settings", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await expect.element(settings).toHaveFocus();

  for (const edit of ["1", "", "+"]) {
    await userEvent.fill(input, edit);
    await userEvent.keyboard("{Escape}");
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("30");
    await expect.element(input).toHaveFocus();
    expect(state.update).not.toHaveBeenCalled();
  }

  await userEvent.keyboard("5");
  await expect.element(input).toHaveValue("5");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  const paste = (text: string) =>
    act(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      input
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
    });

  await paste("1");
  await expect.element(input).toHaveValue("1");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  await paste("+");
  await expect.element(input).toHaveValue("30");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps Settings and the typed age open on an IME Escape", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await userEvent.fill(input, "5");

  for (const composition of [
    { isComposing: true, keyCode: 27 },
    { isComposing: false, keyCode: 229 },
  ]) {
    await act(() =>
      input.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          ...composition,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("5");
  }
  expect(state.update).not.toHaveBeenCalled();
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.click(screen.getByRole("button", { name: `Increase ${rule}` }));
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue("10");
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});

it("shows propose by default when the selected server supports install retention", async () => {
  setup();
  await using screen = await render(panel());
  const control = screen.container.querySelector('[aria-label="Install retention"]');
  expect(control?.textContent).toContain("Propose");
});

it("hides install retention for a server without the additive capability", async () => {
  setup();
  state.installRetentionSupported = false;
  await using screen = await render(panel());
  expect(screen.container.querySelector('[aria-label="Install retention"]')).toBeNull();
});

function cleanupReport(
  environmentId: string,
  count: number,
  omittedCount = 0,
): StorageCleanupReport {
  return {
    trigger: "manual",
    startedAt: "2026-11-16T12:00:00.000Z",
    finishedAt: "2026-11-16T12:01:00.000Z",
    counts: { removed: 0, kept: count + omittedCount, failed: 0 },
    bytesFreed: 0,
    omittedCount,
    entries: Array.from({ length: count }, (_, index) => ({
      kind: "worktree",
      outcome: "kept",
      reason: `Preserved evidence ${environmentId}-${index}`,
      path: `/cleanup-test/${environmentId}/worktree-${index}`,
      projectPath: "/project",
      threadId: null,
      threadTitle: null,
      bytes: null,
      files: null,
      retirement: {
        state: "held",
        reasonCodes: ["live_consumer"],
        receiptId: `${environmentId}-receipt-${index}`,
        fingerprint: null,
        paths: [],
        details: [
          {
            reason: "live_consumer",
            target: "checkout",
            root: "/project",
            fact: `Retirement evidence ${environmentId}-${index}`,
            missingFact: null,
            lineage: [{ owner: "synthetic" }],
            nextAction: "Keep the checkout.",
          },
        ],
        outputObligations: [],
      },
    })),
  };
}

const cleanupRows = (container: HTMLElement) =>
  [...container.querySelectorAll("h3")].filter((heading) =>
    heading.textContent?.startsWith("/cleanup-test/"),
  );

it("pages each device independently, adds ten and shows all", async () => {
  setup();
  state.reports = { "env-a": cleanupReport("env-a", 3, 7), "env-b": cleanupReport("env-b", 20) };
  await using screen = await render(panel());
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(cleanupRows(screen.container)).toHaveLength(8);
  expect(screen.container.textContent).toContain(
    "env-a: Run (action unavailable): Completed · 0 removed, 10 kept",
  );
  expect(screen.container.textContent).toContain(
    "env-b: Run (action unavailable): Completed · 0 removed, 20 kept",
  );
  expect(screen.container.textContent).toContain(
    "env-a: 7 additional results omitted from this report. These were not classified here.",
  );
  await expect
    .element(screen.getByRole("heading", { name: "/cleanup-test/env-b/worktree-4", exact: true }))
    .toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("Preserved evidence env-b-5");
  expect(screen.container.textContent).not.toContain("Retirement evidence env-b-5");
  expect(screen.container.querySelectorAll("details")).toHaveLength(8);

  await screen.getByRole("button", { name: "Show more", exact: true }).click();
  expect(cleanupRows(screen.container)).toHaveLength(18);
  expect(screen.container.textContent).toContain("Showing 15 of 20 results.");
  await screen.getByRole("button", { name: "Show more", exact: true }).click();
  expect(cleanupRows(screen.container)).toHaveLength(23);
  await expect
    .element(screen.getByRole("button", { name: "Show more", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Show all", exact: true }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Show less", exact: true }).click();
  expect(cleanupRows(screen.container)).toHaveLength(8);
  expect(screen.container.querySelectorAll("details")).toHaveLength(8);
  await screen.getByRole("button", { name: "Show all", exact: true }).click();
  expect(cleanupRows(screen.container)).toHaveLength(23);
  expect(screen.container.textContent).toContain("Showing 20 of 20 results.");
});

it("preserves expansion on query rerenders and resets it for a new report or selected hosts", async () => {
  setup();
  state.reports = { "env-a": cleanupReport("env-a", 3), "env-b": cleanupReport("env-b", 20) };
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const view = () => (
    <RegistryContext.Provider value={registry}>
      <StorageCleanupSections />
    </RegistryContext.Provider>
  );
  const refreshReport = () =>
    act(() =>
      registry.refresh(
        serverEnvironment.storageCleanupReport({
          environmentId: "env-b" as EnvironmentId,
          input: {},
        }),
      ),
    );
  await using screen = await render(view());
  await screen.getByRole("button", { name: /Last run/ }).click();
  await screen.getByRole("button", { name: "Show more", exact: true }).click();
  state.reports["env-b"] = cleanupReport("env-b", 20);
  await refreshReport();
  await screen.rerender(view());
  expect(cleanupRows(screen.container)).toHaveLength(18);

  state.reports["env-b"] = { ...state.reports["env-b"]!, finishedAt: "2026-11-16T12:02:00.000Z" };
  await refreshReport();
  expect(cleanupRows(screen.container)).toHaveLength(8);
  await screen.getByRole("button", { name: "Show all", exact: true }).click();
  await act(() => {
    state.targets = state.targets.filter(({ environmentId }) => environmentId === "env-b");
    for (const listener of state.scopeListeners) listener();
  });
  expect(cleanupRows(screen.container)).toHaveLength(5);
  expect(cleanupRows(screen.container).every((row) => row.textContent?.includes("env-b"))).toBe(
    true,
  );
});

it("mounts only five rows per device for a report with more than a thousand entries", async () => {
  setup();
  state.reports = { "env-a": cleanupReport("env-a", 3), "env-b": cleanupReport("env-b", 1001) };
  await using screen = await render(panel());
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(cleanupRows(screen.container)).toHaveLength(8);
  expect(screen.container.querySelectorAll("details")).toHaveLength(8);
  expect(screen.container.textContent).not.toContain("Retirement evidence env-b-1000");
});

it("has no expansion controls for five or fewer available entries, including server omissions", async () => {
  setup();
  state.reports = { "env-a": cleanupReport("env-a", 2, 9), "env-b": cleanupReport("env-b", 3) };
  await using screen = await render(panel());
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(cleanupRows(screen.container)).toHaveLength(5);
  await expect
    .element(screen.getByRole("button", { name: /^Show (more|all|less)$/ }))
    .not.toBeInTheDocument();
  expect(screen.container.textContent).toContain(
    "env-a: 9 additional results omitted from this report. These were not classified here.",
  );
});

it("unmounts a device and its evidence when collapsed without hiding other devices", async () => {
  setup();
  state.reports = { "env-a": cleanupReport("env-a", 7), "env-b": cleanupReport("env-b", 2) };
  await using screen = await render(panel());
  await screen.getByRole("button", { name: /Last run/ }).click();
  await screen.getByRole("button", { name: /env-a.*7 results/ }).click();
  expect(cleanupRows(screen.container)).toHaveLength(2);
  expect(screen.container.textContent).not.toContain("Preserved evidence env-a-0");
  await screen.getByRole("button", { name: /env-a.*7 results/ }).click();
  expect(cleanupRows(screen.container)).toHaveLength(7);
});

it("prioritizes actionable entries, preserves guarded actions and collapses categories independently", async () => {
  const base = cleanupReport("grouped", 1).entries[0]!;
  const ready = {
    ...base,
    path: "/ready",
    threadId: "synthetic-thread" as NonNullable<typeof base.threadId>,
    retirement: {
      ...base.retirement!,
      state: "proposed" as const,
      fingerprint: "synthetic",
      reasonCodes: [],
    },
  };
  const kept = { ...base, path: "/kept" };
  delete kept.retirement;
  const entries = [
    kept,
    { ...base, path: "/removed", outcome: "removed" as const },
    { ...base, path: "/failed", outcome: "failed" as const },
    ready,
  ];
  const onRetire = vi.fn();
  await using screen = await render(
    <CleanupResults
      selectedEnvironmentIds={["grouped"]}
      reports={[
        {
          environmentId: "grouped",
          environmentLabel: "Laptop",
          report: { ...cleanupReport("grouped", 0), entries },
          onRetire,
        },
      ]}
    />,
  );
  const headers = [...screen.container.querySelectorAll("button[aria-expanded]")].map(
    (button) => button.textContent,
  );
  expect(headers[0]).toContain("Laptop4 results");
  const timestamp = screen.container.querySelector('[aria-label^="Completed:"]');
  expect(timestamp?.textContent).not.toBe("");
  expect(timestamp?.getAttribute("aria-label")).toContain("2026");
  await userEvent.tab();
  const deviceToggle = screen.getByRole("button", { name: /Laptop.*4 results/ });
  expect(document.activeElement).toBe(deviceToggle.element());
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent(timestamp!.getAttribute("aria-label")!.replace("Completed: ", ""));
  expect(deviceToggle.element().getAttribute("aria-describedby")).toBe(
    page.getByRole("tooltip").element().id,
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  expect(headers.slice(1)).toEqual([
    "▾Ready to retire 1",
    "▸Needs attention 1",
    "▸Kept 1",
    "▸Removed 1",
  ]);
  expect(screen.container.textContent).not.toContain("/failed");
  await screen.getByRole("button", { name: "Retire", exact: true }).click();
  expect(onRetire).toHaveBeenCalledWith(ready);
  await screen.getByRole("button", { name: /Ready to retire 1/ }).click();
  expect(screen.container.textContent).not.toContain("/ready");
  await screen.getByRole("button", { name: /Needs attention 1/ }).click();
  expect(screen.container.textContent).toContain("/failed");
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .not.toBeInTheDocument();
});
const deleteButton = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Delete now",
  )!;

it("keeps the last completion timestamp in the header when cleanup rules are off", async () => {
  setup();
  state.report = { ...cleanupReport("env-a", 0), operation: "propose" };
  await using screen = await render(panel());
  const toggle = screen.container.querySelector("#storage-cleanup-last-run button")!;
  const timestamp = toggle.parentElement!.querySelector('[aria-label^="Last completed run:"]');
  expect(timestamp?.textContent).not.toBe("");
  expect(timestamp?.getAttribute("aria-label")).toContain("2026");
  expect(toggle.parentElement?.lastElementChild?.contains(timestamp!)).toBe(true);
  await act(() => (toggle as HTMLElement).focus());
  await userEvent.tab();
  expect(document.activeElement).toBe(timestamp);
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent(timestamp!.getAttribute("aria-label")!.replace("Last completed run: ", ""), {
      normalizeWhitespace: false,
    });
  expect(timestamp!.getAttribute("aria-describedby")).toBe(page.getByRole("tooltip").element().id);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  expect(deleteButton(screen.container).disabled).toBe(true);
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(screen.container.textContent).toContain(
    "No retirement candidates reported. No deletion requested.",
  );
  expect(screen.container.textContent).not.toContain("Nothing needed cleanup");
});

it("shows per-machine times and a range instead of assigning the newest time to every machine", async () => {
  setup();
  state.reports = {
    "env-a": cleanupReport("env-a", 0),
    "env-b": { ...cleanupReport("env-b", 0), finishedAt: "2026-11-15T10:00:00.000Z" },
  };
  await using screen = await render(panel());
  const timestamp = screen.container.querySelector('[aria-label^="Last completed run:"]')!;
  expect(timestamp.textContent).toContain(" – ");
  expect(timestamp.getAttribute("aria-label")).toContain("env-a:");
  expect(timestamp.getAttribute("aria-label")).toContain("env-b:");
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(screen.container.querySelectorAll('[aria-label^="Completed:"]')).toHaveLength(2);
});

it("distinguishes no retained report from a completed zero-count run", async () => {
  setup();
  await using screen = await render(panel());
  expect(screen.container.querySelector('[aria-label^="Last completed run:"]')?.textContent).toBe(
    "No report",
  );
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(screen.container.textContent).toContain(
    "No completed report available for this server session.",
  );
  expect(screen.container.textContent).not.toContain("Completed · 0 removed");
});

it("shows no report, not loading, for an empty value from the open report stream", async () => {
  setup();
  state.reportWaiting = true;
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const view = () => (
    <RegistryContext.Provider value={registry}>
      <StorageCleanupSections />
    </RegistryContext.Provider>
  );
  await using screen = await render(view());
  await screen.getByRole("button", { name: /Last run/ }).click();
  expect(screen.container.textContent).toContain(
    "No completed report available for this server session.",
  );
  expect(screen.container.textContent).not.toContain("Loading report");

  state.reports = { "env-a": cleanupReport("env-a", 3) };
  await act(() =>
    registry.refresh(
      serverEnvironment.storageCleanupReport({
        environmentId: "env-a" as EnvironmentId,
        input: {},
      }),
    ),
  );
  await expect.poll(() => cleanupRows(screen.container)).toHaveLength(3);
  expect(screen.container.textContent).not.toContain("Loading report");
});

it("keeps proposal progress and an unconfirmed request visible beside the previous report", async () => {
  setup();
  state.retirementSupported = true;
  state.targets = state.targets.slice(0, 1);
  state.report = { ...cleanupReport("env-a", 0), operation: "cleanup" };
  let fail!: (error: Error) => void;
  state.run.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  await using screen = await render(panel());
  await screen.getByRole("button", { name: /Last run/ }).click();
  await screen.getByRole("button", { name: "Propose retirements", exact: true }).click();
  expect(screen.container.textContent).toContain("Retirement proposal: Running…");
  expect(deleteButton(screen.container).textContent).toBe("Delete now");
  expect(screen.container.textContent).toContain("Previous completed report shown below.");
  const previousTime = screen.container
    .querySelector('[aria-label^="Last completed run:"]')
    ?.getAttribute("aria-label");
  await act(() => fail(new Error("Synthetic connection failure")));
  expect(screen.container.textContent).toContain(
    "Could not confirm completion. Synthetic connection failure",
  );
  expect(
    screen.container
      .querySelector('[aria-label^="Last completed run:"]')
      ?.getAttribute("aria-label"),
  ).toBe(previousTime);
  expect(state.run).toHaveBeenCalledTimes(1);
  expect(state.run).toHaveBeenCalledWith({
    environmentId: "env-a",
    input: { retirement: { action: "propose" } },
  });
});

it("keeps a disconnected pending target unconfirmed when the other machine completes, including all offline", async () => {
  setup();
  setRetentionValues([8, 8]);
  state.retirementSupported = true;
  const base = cleanupReport("env-a", 1);
  const completed: StorageCleanupReport = {
    ...base,
    operation: "cleanup",
    entries: [
      {
        ...base.entries[0]!,
        threadId: "synthetic-thread" as NonNullable<
          StorageCleanupReport["entries"][number]["threadId"]
        >,
        retirement: {
          ...base.entries[0]!.retirement!,
          state: "proposed",
          fingerprint: "synthetic",
          reasonCodes: [],
        },
      },
    ],
  };
  let finishA!: (value: { _tag: "Success"; value: StorageCleanupReport }) => void;
  let failB!: (error: Error) => void;
  state.run.mockImplementation(({ environmentId }: { environmentId: string }) =>
    environmentId === "env-a"
      ? new Promise((resolve) => {
          finishA = resolve;
        })
      : new Promise((_resolve, reject) => {
          failB = reject;
        }),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <StorageCleanupSections />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: /Last run/ }).click();
  await act(() => deleteButton(screen.container).click());
  expect(state.run).toHaveBeenCalledTimes(2);
  await act(() => {
    state.reports["env-a"] = completed;
    registry.refresh(
      serverEnvironment.storageCleanupReport({
        environmentId: "env-a" as EnvironmentId,
        input: {},
      }),
    );
    finishA({ _tag: "Success", value: completed });
  });
  await act(() => {
    state.disconnectedIds = ["env-b"];
    state.targets = [...state.targets];
    for (const listener of state.scopeListeners) listener();
  });
  expect(screen.container.textContent).toContain("env-b: Cleanup: Running…");
  await act(() => failB(new Error("Synthetic transport disconnected")));
  const lastRun = screen.container.querySelector("#storage-cleanup-last-run")!;
  expect(lastRun.textContent).toContain("env-b: Cleanup: Could not confirm completion.");
  const timestamp = lastRun.querySelector('[aria-label^="Last completed run:"]')!;
  expect(timestamp.textContent).toBe("Time unavailable");
  expect(timestamp.getAttribute("aria-label")).toContain("env-b: No completion time available");
  expect(lastRun.textContent).not.toContain("on every machine");
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .toBeInTheDocument();
  await act(() => {
    state.deniedIds = ["env-a"];
    registry.refresh(serverEnvironment.runStorageCleanup.permissionAtom("env-a" as EnvironmentId));
  });
  expect(deleteButton(screen.container).disabled).toBe(true);
  await expect
    .element(screen.getByRole("button", { name: "Propose retirements", exact: true }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .not.toBeInTheDocument();

  await act(() => {
    state.disconnectedIds = ["env-a", "env-b"];
    state.targets = [...state.targets];
    for (const listener of state.scopeListeners) listener();
  });
  expect(screen.container.querySelector("#storage-cleanup-last-run")?.textContent).toContain(
    "env-b: Cleanup: Could not confirm completion.",
  );
  expect(deleteButton(screen.container).disabled).toBe(true);
  await expect
    .element(screen.getByRole("button", { name: "Propose retirements", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .not.toBeInTheDocument();
  await act(() => deleteButton(screen.container).click());
  expect(state.run).toHaveBeenCalledTimes(2);
});

it("does not resurrect a completed request warning after its report is replaced by a newer manual report", async () => {
  setup();
  state.targets = state.targets.slice(0, 1);
  state.retirementSupported = true;
  state.report = cleanupReport("env-a", 0);
  const completed = {
    ...cleanupReport("env-a", 0),
    operation: "propose" as const,
    startedAt: "2026-11-16T13:00:00.000Z",
    finishedAt: "2026-11-16T13:01:00.000Z",
  };
  let finish!: (value: { _tag: "Success"; value: StorageCleanupReport }) => void;
  state.run.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <StorageCleanupSections />
    </RegistryContext.Provider>,
  );
  const publish = (report: StorageCleanupReport) =>
    act(() => {
      state.reports["env-a"] = report;
      registry.refresh(
        serverEnvironment.storageCleanupReport({
          environmentId: "env-a" as EnvironmentId,
          input: {},
        }),
      );
    });
  await screen.getByRole("button", { name: /Last run/ }).click();
  await screen.getByRole("button", { name: "Propose retirements", exact: true }).click();
  await act(() => finish({ _tag: "Success", value: completed }));
  expect(screen.container.textContent).toContain("Waiting for the retained report to update.");
  await publish(completed);
  expect(screen.container.textContent).not.toContain("Waiting for the retained report to update.");
  expect(screen.container.textContent).not.toContain("Previous completed report shown below.");
  await publish({
    ...completed,
    operation: "cleanup",
    startedAt: "2026-11-16T14:00:00.000Z",
    finishedAt: "2026-11-16T14:01:00.000Z",
    counts: { removed: 3, kept: 0, failed: 0 },
  });
  expect(screen.container.textContent).toContain("Cleanup: Completed · 3 removed");
  expect(screen.container.textContent).not.toContain("Waiting for the retained report to update.");
  expect(screen.container.textContent).not.toContain("Previous completed report shown below.");
  expect(state.run).toHaveBeenCalledTimes(1);
});

const retirableEntry = (patch: { reasonCodes?: string[]; paths?: string[] } = {}) => {
  const base = cleanupReport("retire", 1).entries[0]!;
  return {
    ...base,
    path: "/cleanup-test/retire/ready",
    threadId: "synthetic-thread" as NonNullable<typeof base.threadId>,
    retirement: {
      ...base.retirement!,
      state: "proposed" as const,
      fingerprint: "synthetic",
      reasonCodes: patch.reasonCodes ?? [],
      paths: patch.paths ?? [],
      details: [],
    },
  } as StorageCleanupReport["entries"][number];
};

function batchRetirementFixture(count: number) {
  setup();
  state.retirementSupported = true;
  const entries = Array.from({ length: count }, (_, index) => {
    const path = `/cleanup-test/retire/batch-${index}`;
    const ready = retirableEntry({ paths: [`${path}/cache`] });
    return {
      ...ready,
      path,
      threadId: `synthetic-batch-${index}` as NonNullable<typeof ready.threadId>,
      retirement: { ...ready.retirement!, fingerprint: `fingerprint-${index}` },
    };
  });
  state.reports = {
    "env-a": {
      ...cleanupReport("env-a", 0),
      operation: "propose",
      entries: [...entries, cleanupReport("env-a", 1).entries[0]!],
    },
    "env-b": { ...cleanupReport("env-b", 0), operation: "propose", entries },
  };
  return entries;
}

async function openRetireAll(screen: Screen) {
  await screen.getByRole("button", { name: /Last run/ }).click();
  const retireAll = screen
    .getByRole("region", { name: "env-a: Ready to retire", exact: true })
    .getByRole("button", { name: "Retire all", exact: true });
  await expect.element(retireAll).toBeInTheDocument();
  const collapsiblePanel = screen.container.querySelector<HTMLElement>(
    '[data-slot="collapsible-panel"]',
  )!;
  retireAll.element().scrollIntoView({ block: "center" });
  expect(collapsiblePanel.scrollTop).toBe(0);
  await retireAll.click();
  return page.getByRole("alertdialog", { name: /Retire .* worktrees on env-a/ });
}

it("confirms all ready checkouts on one machine, including rows beyond the first page", async () => {
  const entries = batchRetirementFixture(6);
  const result = (index: number) => {
    const entry = entries[index]!;
    return {
      _tag: "Success",
      value: {
        ...cleanupReport("env-a", 0),
        operation: "retire",
        entries: [
          {
            ...entry,
            outcome: index === 0 ? "kept" : "removed",
            retirement: { ...entry.retirement, state: index === 0 ? "held" : "retired" },
          },
        ],
      },
    };
  };
  let finishFirst!: (report: ReturnType<typeof result>) => void;
  state.run.mockImplementationOnce(
    () => new Promise<ReturnType<typeof result>>((resolve) => (finishFirst = resolve)),
  );
  state.run.mockImplementation(() => Promise.resolve(result(state.run.mock.calls.length - 1)));
  await using screen = await render(
    <>
      {panel()}
      <ConfirmDialogHost />
    </>,
  );

  const dialog = await openRetireAll(screen);
  await expect
    .element(dialog.getByRole("heading", { name: "Retire 6 worktrees on env-a?", exact: true }))
    .toBeVisible();
  expect(dialog.element().textContent).toContain("/cleanup-test/retire/batch-5/cache");
  expect(dialog.element().textContent).not.toContain("/cleanup-test/env-a/worktree-0");
  expect(state.run).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => state.run.mock.calls.length).toBe(1);
  await expect
    .element(
      screen
        .getByRole("region", { name: "env-a: Ready to retire", exact: true })
        .getByRole("button", { name: "Retire all", exact: true }),
    )
    .toBeDisabled();

  finishFirst(result(0));
  await expect.poll(() => state.run.mock.calls.length).toBe(6);
  expect(state.run.mock.calls).toEqual(
    entries.map((entry) => [
      {
        environmentId: "env-a",
        input: {
          retirement: {
            action: "retire",
            threadId: entry.threadId,
            worktreePath: entry.path,
            expectedFingerprint: entry.retirement.fingerprint,
            coveredPaths: entry.retirement.paths,
          },
        },
      },
    ]),
  );
});

it("leaves a checkout a thread needs out of Retire all", async () => {
  const entries = batchRetirementFixture(3);
  const [needed, ...ready] = entries;
  state.reports["env-a"] = {
    ...state.reports["env-a"]!,
    entries: [
      {
        ...needed!,
        reason: "Thread is watching a pull request",
        retirement: {
          ...needed!.retirement,
          keptFor: [
            {
              threadId: needed!.threadId,
              title: "Waiting",
              reason: "thread is watching a pull request",
            },
          ],
        },
      },
      ...ready,
    ],
  };
  state.run.mockImplementation(({ input }) =>
    Promise.resolve({
      _tag: "Success",
      value: {
        ...cleanupReport("env-a", 0),
        operation: "retire",
        entries: ready
          .filter((entry) => entry.threadId === input.retirement.threadId)
          .map((entry) => ({ ...entry, retirement: { ...entry.retirement, state: "retired" } })),
      },
    }),
  );
  await using screen = await render(
    <>
      {panel()}
      <ConfirmDialogHost />
    </>,
  );
  const dialog = await openRetireAll(screen);
  expect(dialog.element().textContent).not.toContain(needed!.path);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => state.run.mock.calls.length).toBe(2);
  expect(state.run.mock.calls.map(([call]) => call.input.retirement.threadId)).toEqual(
    ready.map((entry) => entry.threadId),
  );
});

it("can cancel Retire all without requesting a retirement", async () => {
  batchRetirementFixture(2);
  await using screen = await render(
    <>
      {panel()}
      <ConfirmDialogHost />
    </>,
  );
  const dialog = await openRetireAll(screen);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(state.run).not.toHaveBeenCalled();
});

it("stops Retire all when the server cannot confirm the selected checkout's outcome", async () => {
  const [entry] = batchRetirementFixture(2);
  state.run.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      ...cleanupReport("env-a", 0),
      operation: "retire",
      entries: [
        {
          ...entry!,
          outcome: "failed",
          retirement: { ...entry!.retirement, state: "unknown" },
        },
      ],
    },
  });
  await using screen = await render(
    <>
      {panel()}
      <ConfirmDialogHost />
    </>,
  );
  const dialog = await openRetireAll(screen);
  await dialog.getByRole("button", { name: "Confirm" }).click();

  await expect.element(screen.getByText(/Batch stopped at worktree 1 of 2/).last()).toBeVisible();
  expect(state.run).toHaveBeenCalledTimes(1);
});

it("a retirement proposal opens Last run and shows Ready to retire", async () => {
  setup();
  state.retirementSupported = true;
  state.targets = state.targets.slice(0, 1);
  const proposal: StorageCleanupReport = {
    ...cleanupReport("env-a", 0),
    operation: "propose",
    entries: [retirableEntry()],
  };
  state.report = proposal;
  state.run.mockResolvedValue({ _tag: "Success", value: proposal });
  await using screen = await render(panel());
  const lastRun = () => screen.container.querySelector("#storage-cleanup-last-run button")!;
  expect(lastRun().getAttribute("aria-expanded")).toBe("false");
  await screen.getByRole("button", { name: "Propose retirements", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: /Ready to retire 1/ })).toBeVisible();
  expect(lastRun().getAttribute("aria-expanded")).toBe("true");
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .toBeInTheDocument();
});

it("untracked entries show the keep-setting hold and no Retire", async () => {
  await using screen = await render(
    <CleanupResults
      selectedEnvironmentIds={["held"]}
      reports={[
        {
          environmentId: "held",
          environmentLabel: "Mini",
          report: {
            ...cleanupReport("held", 0),
            operation: "propose",
            entries: [
              {
                ...retirableEntry({ reasonCodes: ["untracked"] }),
                retirement: {
                  ...retirableEntry().retirement!,
                  state: "held",
                  reasonCodes: ["untracked"],
                },
              },
            ],
          },
          onRetire: vi.fn(),
        },
      ]}
    />,
  );
  expect(screen.container.textContent).toContain(
    'set "Keep worktrees with local changes" (Settings → Worktrees) to "Edited tracked files"',
  );
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .not.toBeInTheDocument();
});

it("explains why Retire is hidden above 200 covered paths", async () => {
  const paths = Array.from({ length: 201 }, (_, index) => `/cleanup-test/retire/ready/f${index}`);
  await using screen = await render(
    <CleanupResults
      selectedEnvironmentIds={["wide"]}
      reports={[
        {
          environmentId: "wide",
          environmentLabel: "Mini",
          report: {
            ...cleanupReport("wide", 0),
            operation: "propose",
            entries: [retirableEntry({ paths })],
          },
          onRetire: vi.fn(),
        },
      ]}
    />,
  );
  expect(screen.container.textContent).toContain(
    "Retire is unavailable: this checkout covers 201 paths, more than the 200 one retirement can authorize.",
  );
  await expect
    .element(screen.getByRole("button", { name: "Retire", exact: true }))
    .not.toBeInTheDocument();
});

it("status shows without cleanup rules", async () => {
  setup();
  state.targets = state.targets.slice(0, 1);
  state.report = { ...cleanupReport("env-a", 2), operation: "propose" };
  await using screen = await render(panel());
  expect(deleteButton(screen.container).disabled).toBe(true);
  const row = deleteButton(screen.container).parentElement!.parentElement!;
  expect(row.textContent).toContain("Retirement proposal: Completed · 2 reviewed, 0 failed");
  expect(row.textContent).toContain("Turn on a cleanup rule to use Delete now.");
});

const copiesBase: InstallCopiesStatus = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  status: "proposed",
  removed: 0,
  removedBytes: 0,
};
const copies = {
  offered: 4,
  offeredBytes: 40_000_000_000,
  keptBytes: 10_000_000_000,
  uncovered: 0,
  uncoveredBytes: 0,
};
/** English source text, as the app shows it without a translation. */
const english = ((strings: TemplateStringsArray, ...values: ReadonlyArray<object>) =>
  strings.reduce(
    (text, part, index) =>
      text + part + (index < values.length ? String(Object.values(values[index]!)[0]) : ""),
    "",
  )) as unknown as Parameters<typeof describeOldDatabaseCopies>[2];
const copiesText = (status: Partial<InstallCopiesStatus>, retire = false) =>
  describeOldDatabaseCopies({ ...copiesBase, ...status }, retire, english);

describe("describeOldDatabaseCopies", () => {
  it("says how many copies can go, their size and what stays", () => {
    expect(copiesText({ copies })).toEqual({
      stuck: false,
      lines: [
        "4 old copies (40.0 GB) can be removed.",
        "Nothing is removed unless you choose Retire above.",
        "One copy stays (10.0 GB): the one that undoes the version you are running.",
      ],
    });
    expect(copiesText({ copies: { ...copies, offered: 1 } }, true).lines.slice(0, 2)).toEqual([
      "1 old copy (40.0 GB) can be removed.",
      "Removal starts about a minute after Jones Code next starts.",
    ]);
  });

  it("says what the last cleanup removed and names copies it does not cover", () => {
    expect(
      copiesText({
        status: "retired",
        removed: 4,
        removedBytes: 40_000_000_000,
        copies: {
          offered: 0,
          offeredBytes: 0,
          keptBytes: 0,
          uncovered: 2,
          uncoveredBytes: 20_000_000_000,
        },
      }).lines,
    ).toEqual([
      "The last cleanup removed 4 old copies (40.0 GB).",
      "There are no old copies to remove.",
      "Not part of this cleanup: 2 copies (20.0 GB) set aside by updates that were undone.",
    ]);
  });

  it.each([
    ["Unsettled database retirement; retention held.", "did not finish cleanly"],
    [`stale-attempt-selection:abc->missing:${"d".repeat(64)}`, "no longer on this computer"],
    ["Missing manual recovery generation; preserved.", "no longer on this computer"],
    ["Unknown install retention setting; preserved.", "does not recognize"],
  ])("explains a stuck cleanup in plain words: %s", (reason, words) => {
    const result = copiesText({ status: "held", reason, heldBytes: 50_000_000_000 });
    expect(result.stuck).toBe(true);
    expect(result.lines[0]).toContain("Cleanup is stuck, so nothing is being removed.");
    expect(result.lines[0]).toContain(words);
    expect(result.lines[1]).toBe("About 50.0 GB of old copies is waiting.");
    expect(result.detail).not.toMatch(/[a-f0-9]{13}/);
  });

  it("tells the owner how an interrupted cleanup finishes", () => {
    const interrupted = {
      status: "held",
      reason: "database-retirement-pending:a",
      resumable: true,
    };
    expect(copiesText(interrupted).lines[0]).toContain("Choose Retire above");
    expect(copiesText(interrupted, true).lines[0]).toContain("each time it starts");
  });

  it("does not call a check that met a running install stuck", () => {
    for (const reason of [
      "busy",
      "An update is being installed; cleanup continues at the next start.",
    ])
      expect(copiesText({ status: "held", reason })).toEqual({
        stuck: false,
        lines: [
          "An update or install was running during the last check. Jones Code checks again at its next start.",
        ],
      });
  });
});

const copiesMachine = (
  id: string,
  installRetention: "propose" | "retire",
  installCopies = true,
) => ({
  environmentId: id as EnvironmentId,
  label: id,
  serverConfig: {
    settings: { storageCleanup: { installRetention } },
    environment: { capabilities: { installCopies } },
  } as never,
});
const copiesAnswer = (id: string, status: InstallCopiesStatus | null) =>
  [
    serverEnvironment.installCopies({ environmentId: id as EnvironmentId, input: {} }),
    AsyncResult.success(status),
  ] as const;
const copiesReport: InstallCopiesStatus = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  status: "proposed",
  copies: { offered: 2, offeredBytes: 4e9, keptBytes: 2e9, uncovered: 0, uncoveredBytes: 0 },
  removed: 0,
  removedBytes: 0,
};
const { copies: _, ...uncounted } = copiesReport;

it("shows each machine's copies under its own approval and skips machines with none", async () => {
  const screen = await render(
    <RegistryProvider
      initialValues={[
        copiesAnswer("laptop", copiesReport),
        copiesAnswer("desk", { ...uncounted, status: "held", reason: "Unsettled warm recovery." }),
        copiesAnswer("server", null),
        // An older server that never advertised the read stays out even if an answer is cached.
        copiesAnswer("older", copiesReport),
      ]}
    >
      <OldDatabaseCopies
        environments={[
          copiesMachine("laptop", "retire"),
          copiesMachine("desk", "propose"),
          copiesMachine("server", "propose"),
          copiesMachine("older", "propose", false),
        ]}
      />
    </RegistryProvider>,
  );
  await expect.element(screen.getByText("Old database copies on laptop")).toBeVisible();
  await expect.element(screen.getByText("2 old copies (4.0 GB) can be removed.")).toBeVisible();
  await expect
    .element(screen.getByText("Removal starts about a minute after Jones Code next starts."))
    .toBeVisible();
  await expect.element(screen.getByText("Old database copies on desk")).toBeVisible();
  await expect.element(screen.getByText(/Cleanup is stuck/)).toBeVisible();
  await expect.element(screen.getByText("Detail: Unsettled warm recovery.")).toBeVisible();
  expect(screen.getByText(/copies on (server|older)/).elements()).toEqual([]);
});
