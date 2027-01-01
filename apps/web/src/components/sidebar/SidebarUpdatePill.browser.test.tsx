import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { JonesInstallPlanState } from "@t3tools/contracts/jones/installPlan";
import type { JonesUpdateProvenance } from "@t3tools/contracts/jones/jonesUpdates";
import { startPlan } from "@t3tools/client-runtime/jones/install-plan";
import { getMessages } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { JonesSidebarUtilityMenu } from "../../jones/navigation/JonesSidebarUtilityMenu";
import { installStatusStore, type InstallStatusDevice } from "../../jones/installStatus/panelUi";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    run: vi.fn(async () => {}),
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        run: mocks.run,
        jonesMachineCount: mocks.rows.length,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
        uncheckedProvidersNote: null,
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

describe("SidebarUpdatePill update everything", () => {
  it.each([true, false])(
    "defaults auto-install on, binds choices to one review and sends only the confirmed selection (seconds %s)",
    async (numeric) => {
      const laptopId = EnvironmentId.make("laptop");
      const peer = EnvironmentId.make("mini");
      const build: JonesUpdateProvenance = {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: "a".repeat(40),
        sourceTree: "b".repeat(40),
        version: "0.1.2",
        workflow: "artifact-desktop-mac.yml",
        runId: 1,
        runAttempt: 1,
        artifactId: 101,
        artifactDigest: "c".repeat(64),
        platform: "darwin",
        architecture: "arm64",
      };
      const reissued = { ...build, artifactId: 102 };
      const update: DesktopUpdateState = {
        ...nightlyUpdate([]),
        availableVersion: build.version!,
        jones: {
          source: "jones-actions",
          channel: "jones-main",
          phase: "available",
          capability: { check: true, download: true, install: true },
          provenance: build,
        },
      };
      const device: InstallStatusDevice = {
        environmentId: peer,
        label: "Mini",
        canOperate: true,
        fleetStatus: null,
        observation: {
          freshness: "fresh",
          state: {
            ...update.jones!,
            environmentId: peer,
            currentVersion: "0.1.1",
            installedSource: {
              repository: build.repository,
              sha: "d".repeat(40),
              tree: "e".repeat(40),
            },
            capability: { ...update.jones!.capability, operations: 1, exactSource: true },
          },
        },
      };
      const state: JonesInstallPlanState = {
        schema: 1,
        last: null,
        current: null,
        laptop: {
          environmentId: laptopId,
          observedAt: "2026-11-12T15:00:00Z",
          activationBlocked: false,
          activeGeneration: "generation-1",
        },
        view: {
          complete: false,
          laptopAutoInstall: 1,
          autoInstall: 1,
          // A limit set from the CLI for the reissued build only.
          ...(numeric
            ? {
                migrationLimit: 1,
                pendingMigration: {
                  environmentId: laptopId,
                  generation: "generation-1",
                  target: {
                    repository: reissued.repository,
                    sourceSha: reissued.sourceSha,
                    sourceTree: reissued.sourceTree,
                    version: reissued.version!,
                    laptopArtifactId: reissued.artifactId,
                  },
                  migrationSeconds: 765,
                },
              }
            : {}),
        },
      };
      const select = vi.fn(async () => true);
      const installPlan = async () => ({ state });
      using _bridge = stubGlobal("desktopBridge", {
        installPlan,
        selectJonesUpdateBuild: select,
        listJonesUpdateBuilds: async () => ({ builds: [build, reissued], unavailable: false }),
      });
      installStatusStore.bindDesk(installPlan);
      installStatusStore.update({ devices: [device] });
      using _cleanup = {
        [Symbol.dispose]() {
          installStatusStore.update({ native: null, desktop: null, devices: [] });
        },
      };
      const row = {
        environmentId: peer,
        label: "Mini",
        app: null,
        providers: ["Codex"],
        skipped: null,
        jonesHandoffNotice: "Install status",
      };
      setup(update, { hasUpdates: true, rows: [row] });
      mocks.run.mockClear();
      await using screen = await render(<SidebarUpdatePill />);
      const open = screen.getByRole("button", { name: /^Review Jones Code/ });
      const all = page.getByRole("checkbox", { name: "Auto-install on all selected machines" });
      const laptop = page.getByRole("checkbox", { name: "Auto-install on Laptop" });
      const mini = page.getByRole("checkbox", { name: "Auto-install on Mini" });
      const includeMini = page.getByRole("checkbox", { name: "Include Mini" });
      const migration = page.getByRole("checkbox", { name: /Allow 30 minutes/ });
      const seconds = page.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" });
      const cliLimit = page.getByText(/Laptop migration limit: 765 seconds, set from the CLI/);
      const warning = page.getByText(/interrupt running threads/);
      const automatic = page.getByRole("button", { name: "Download and auto-install" });
      const manual = page.getByRole("button", { name: "Download selected build" });
      const expectAllOn = async () => {
        await expect.element(all).toBeChecked();
        await expect.element(laptop).toBeChecked();
        await expect.element(mini).toBeChecked();
        await expect.element(automatic).toBeVisible();
      };
      await open.click();
      await expectAllOn();
      const { fleetStatus: _fleet, ...deviceWithoutEnrollment } = device;
      await act(() =>
        installStatusStore.update({
          devices: [{ ...deviceWithoutEnrollment, fleetStatusState: "failed" }],
        }),
      );
      await expect.element(includeMini).not.toBeInTheDocument();
      await page.getByRole("button", { name: "1 skipped" }).click();
      await expect
        .element(
          page.getByText(
            "Device is online, but couldn't read its update enrollment status. Choose Refresh now.",
            { exact: true },
          ),
        )
        .toBeVisible();
      await expect
        .element(page.getByText("Waiting for verified update access"))
        .not.toBeInTheDocument();
      await act(() => installStatusStore.update({ devices: [device] }));
      // Every eligible machine starts with auto-install on; Laptop timing lives on its own details.
      await expectAllOn();
      await expect.element(warning).toBeVisible();
      await expect.element(page.getByText(/full backup copy/)).toBeVisible();
      await expect.element(seconds).not.toBeInTheDocument();
      await expect.element(migration).not.toBeInTheDocument();
      await expect.element(cliLimit).not.toBeInTheDocument();
      await mini.click();
      await expect.element(all).toHaveAttribute("data-indeterminate");
      await laptop.click();
      await expect.element(all).not.toBeChecked();
      await expect.element(warning).not.toBeInTheDocument();
      await expect.element(manual).toBeVisible();
      await page.getByRole("button", { name: "Cancel" }).click();
      expect(select).not.toHaveBeenCalled();
      expect(mocks.run).not.toHaveBeenCalled();
      await open.click();
      await expectAllOn();
      await all.click();
      await expect.element(laptop).not.toBeChecked();
      await userEvent.selectOptions(
        page.getByRole("combobox", { name: "Jones Code build" }),
        "102",
      );
      // Another build is another review, so it starts again from the default.
      await expectAllOn();
      if (numeric) await expect.element(cliLimit).toBeVisible();
      await laptop.click();
      await act(() => {
        mocks.rows = [];
        mocks.notify();
      });
      await expect.element(laptop).toBeChecked();
      await expect.element(mini).not.toBeInTheDocument();
      await act(() => {
        mocks.rows = [row];
        mocks.notify();
      });
      await expectAllOn();
      await includeMini.click();
      await expect.element(mini).not.toBeInTheDocument();
      await expect.element(all).toBeChecked();
      await includeMini.click();
      await expect.element(mini).toBeChecked();
      await includeMini.click();
      await expect.element(page.getByText("Codex")).toBeVisible();
      await expect.element(warning).toBeVisible();
      await automatic.click();
      await vi.waitFor(() =>
        expect(mocks.run).toHaveBeenCalledExactlyOnceWith({
          reviewedBuild: reissued,
          installOptions: {
            laptopId,
            selected: new Set([laptopId]),
            autoInstall: new Set([laptopId]),
            // The CLI limit stays bound to native state; this review sends no override.
            ...(numeric ? { migrationReviewKey: expect.any(String) } : {}),
          },
        }),
      );
      expect(select).toHaveBeenCalledExactlyOnceWith(reissued);
    },
  );

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

describe("SidebarUpdatePill Install status entrypoint", () => {
  const upToDate: DesktopUpdateState = {
    ...nightlyUpdate([]),
    status: "up-to-date",
    availableVersion: null,
  };

  it("reopens a completed plan while this app is up to date", async () => {
    const environmentId = EnvironmentId.make("laptop");
    const last = startPlan({
      planId: "11111111-1111-4111-8111-111111111111",
      origin: "update-button",
      target: {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: "a".repeat(40),
        sourceTree: "b".repeat(40),
        version: "0.1.2",
      },
      from: { version: "0.1.1" },
      laptopEnvironmentId: environmentId,
      select: [],
      now: "2026-12-14T12:00:00.000Z",
    });
    const state: JonesInstallPlanState = {
      schema: 1,
      current: null,
      last,
      laptop: { environmentId, observedAt: "2026-12-14T12:00:00.000Z", activationBlocked: false },
      view: { complete: false },
    };
    const installPlan = vi.fn(async () => ({ state }));
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { installPlan, checkForUpdate });
    installStatusStore.bindDesk(installPlan);
    installStatusStore.update({ native: state });
    using _cleanup = {
      [Symbol.dispose]() {
        installStatusStore.update({ native: null, desktop: null, devices: [], open: false });
      },
    };
    setup(upToDate);
    await using screen = await render(<SidebarUpdatePill />);

    await userEvent.click(screen.getByRole("button", { name: "Open Install status" }));

    await vi.waitFor(() =>
      expect(installStatusStore.get()).toMatchObject({ open: true, showLast: true }),
    );
    await vi.waitFor(() => expect(checkForUpdate).toHaveBeenCalledOnce());
  });

  it("stays hidden with nothing to update and no install plan", async () => {
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate: vi.fn() });
    setup(upToDate);
    await using screen = await render(<SidebarUpdatePill />);

    expect(screen.container.querySelector("button")).toBeNull();
  });
});

describe("SidebarUpdatePill manual update", () => {
  it("copies Jones update help instead of opening upstream downloads", async () => {
    const manual: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "manual",
      currentVersion: "0.1.9",
      availableVersion: "0.1.10",
    };
    const openExternal = vi.fn(async () => true);
    using _bridge = stubGlobal("desktopBridge", { openExternal });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      setup(manual, { isElectron: true });
      await using _screen = await render(<SidebarUpdatePill />);

      await userEvent.click(page.getByRole("button", { name: "Manual update required" }));
      await expect.element(page.getByText("Update 0.1.10 available")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Open downloads" }))
        .not.toBeInTheDocument();
      await userEvent.click(page.getByRole("button", { name: "Copy update help" }));

      await expect
        .poll(() => writeText.mock.lastCall?.[0])
        .toContain(
          "Jones Code 0.1.9 found version 0.1.10, but this copy cannot install updates itself.",
        );
      expect(writeText.mock.lastCall?.[0]).toContain("docs/user/updating.md");
      await expect.element(page.getByRole("button", { name: "Copied update help" })).toBeVisible();
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      writeText.mockRestore();
    }
  });
});

describe("SidebarUpdatePill install", () => {
  it("moves the release notes into the install dialog when a screen reader opens it", async () => {
    using _bridge = stubGlobal("desktopBridge", { getLocalEnvironmentBootstraps: () => [] });
    setup({
      ...nightlyUpdate([
        { version: "0.0.50-nightly.2", items: ["Faster sidebar scrolling."], totalItems: 1 },
      ]),
      status: "downloaded",
      downloadedVersion: "0.0.50-nightly.2",
    });
    await using screen = await render(
      <>
        <SidebarUpdatePill />
        <ConfirmDialogHost />
      </>,
    );
    // Already loaded in the running app, where the dialog takes focus right after the press.
    await getMessages();
    await userEvent.tab();
    await expect.element(page.getByText("Faster sidebar scrolling.")).toBeVisible();

    // Screen readers turn Enter into a whole pointer press. Base UI ignores focus moves until its
    // 0 ms pointerdown timer fires, and in the app the dialog takes focus before that.
    const setTimeout = window.setTimeout;
    using _timers = vi
      .spyOn(window, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        setTimeout(run, ms || 250)) as typeof window.setTimeout);
    const button = screen.getByRole("button", { name: /restart and install/ }).element();
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));

    await expect.element(page.getByRole("button", { name: "Confirm" })).toHaveFocus();
    const notes = page.getByText("Faster sidebar scrolling.");
    await expect
      .element(
        page
          .getByRole("region", { name: "Update release notes" })
          .getByText("Faster sidebar scrolling."),
      )
      .toBeVisible();
    await expect.element(notes).toHaveLength(1);
  });
});

describe("sidebar footer buttons at the narrowest sidebar", () => {
  it.each([
    ["one update button", "up-to-date"],
    ["the manual update notice and Update everything", "manual"],
  ] as const)("keeps every button inside with %s", async (_, status) => {
    await page.viewport(1280, 800);
    setup({ ...nightlyUpdate([]), status }, { hasUpdates: true });
    await using screen = await render(
      <ToastProvider>
        <SidebarProvider>
          <div data-testid="footer" style={{ width: 192 }}>
            <JonesSidebarUtilityMenu />
          </div>
        </SidebarProvider>
      </ToastProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "Update everything" })).toBeVisible();
    const footer = screen.getByTestId("footer").element();
    const { right } = footer.getBoundingClientRect();
    for (const button of footer.querySelectorAll("button")) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(right);
    }
  });
});
