import "./testing/reactOwnerStacks";
import { applyThemePalette } from "../../themePalette";
// oxlint-disable-next-line t3code/require-disposable-render -- Reuses a mounted GTProvider/root shell across compatible tests and disposes it when the file finishes.
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useLocation } from "@tanstack/react-router";
import { memo, type ReactNode } from "react";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesInstallPlan,
  JonesInstallPlanHostOperation,
  JonesInstallPlanResult,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import { act, render, type Screen } from "../../../test/render";
import "../../index.css";
import { InstallStatusPanel } from "./InstallStatusPanel";
import { INSTALL_STATUS_PATH, InstallStatusPage } from "./InstallStatusPage";
import { InstallStatusSidebar } from "./InstallStatusSidebar";
import { startMainAppLocationTracking } from "../../components/sidebar/mainAppLocation";
import {
  createInstallStatusStore,
  type InstallStatusDevice,
  type InstallStatusStore,
} from "./panelUi";
import { startInstallPlanController } from "./InstallPlanController";
import { startInstallStatusPoller } from "./InstallStatusPoller";
import { bindInstallPlanServices, type InstallPlanServices } from "./services";
import { STATUS_POLL_CADENCE } from "@t3tools/client-runtime/jones/install-plan";
import { JonesOperationNotSentError } from "@t3tools/client-runtime/jones/updates";
import {
  handOffJonesTargets,
  routeInstallStatusPill,
  selectionFor,
  targetForDesktop,
} from "./entrypoints";
import { createScriptedInstallPlan, FIXTURE_HOSTS } from "../updates/fixtures/install-preview-plan";

const poll: typeof expect.poll = (actual, options) =>
  expect.poll(actual, { interval: 5, ...options });

let noMotionStyle: HTMLStyleElement | null = null;
function ensureNoMotionStyle() {
  if (noMotionStyle) return;
  noMotionStyle = document.createElement("style");
  noMotionStyle.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(noMotionStyle);
}

const FixtureThreads = memo(function FixtureThreads() {
  return (
    <div className="min-h-24 flex-1 overflow-y-auto" data-threads tabIndex={0}>
      {Array.from({ length: 30 }, (_, i) => (
        <p key={i} className="p-2">
          Fixture thread {i + 1}
        </p>
      ))}
    </div>
  );
});

let sharedScreen: Screen | null = null;
let sharedPanelGeneration = 0;

async function disposeSharedScreen() {
  const current = sharedScreen;
  sharedScreen = null;
  if (!current) return;
  await current[Symbol.asyncDispose]();
}

// oxlint-disable-next-line t3code/require-disposable-render -- Invalidates the reused root if a test fails mid-way so state cannot leak.
afterEach(async (ctx) => {
  if (ctx.task.result?.state === "fail") {
    await disposeSharedScreen();
  }
});

// oxlint-disable-next-line t3code/require-disposable-render -- Tears down the shared root and style tag when the file finishes.
afterAll(async () => {
  try {
    await disposeSharedScreen();
  } finally {
    noMotionStyle?.remove();
    noMotionStyle = null;
  }
});

const source = "a".repeat(40);
function initialDesktop(): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "latest",
    currentVersion: "0.1.0-fixture.1",
    availableVersion: "0.1.0-fixture.2",
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    jones: {
      source: "jones-actions",
      channel: "jones-main",
      phase: "available",
      currentVersion: "0.1.0-fixture.1",
      capability: { check: true, download: true, install: true, operations: 1 },
      installedSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: "b".repeat(40),
        tree: "c".repeat(40),
      },
      provenance: {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: source,
        sourceTree: "d".repeat(40),
        version: "0.1.0-fixture.2",
        workflow: "fixture-only",
        runId: 1,
        runAttempt: 1,
        artifactId: 9001,
        artifactDigest: "e".repeat(64),
        platform: "darwin",
        architecture: "arm64",
      },
    },
  };
}
const fixtureRecoveryToken = "22222222-2222-4222-8222-222222222222";

async function setup(
  options: {
    laptopOptions?: boolean;
    migrationLimit?: boolean;
    refuseFirstDownload?: boolean;
    refuseFirstInstall?: boolean;
    loseCleanupReply?: boolean;
    cleanupAttachmentState?: "absent" | "attached" | "mounted";
    refuseCleanupReport?: boolean;
    declineManualClosure?: boolean;
    loseManualClosureReply?: boolean;
    recoveryHistory?: boolean;
    retainedFollower?: (typeof FIXTURE_HOSTS)[number];
    bindAfterMount?: boolean;
    now?: () => number;
    /** Renders this instead of the compact sidebar panel, under a test router at `route`. */
    ui?: (store: InstallStatusStore) => ReactNode;
    route?: string;
  } = {},
) {
  let desktop = initialDesktop();
  const updates = new Set<(value: DesktopUpdateState) => void>();
  const calls: { action: string; input?: unknown }[] = [];
  const fixture = createScriptedInstallPlan({
    readDesktop: () => desktop,
    publishDesktop: (state) => {
      desktop = state;
      fixture.laptopChanged();
      for (const listener of updates) listener(state);
    },
    record: (action, input) => calls.push({ action, input }),
    ...(options.recoveryHistory ? { recoveryHistory: true } : {}),
    ...(options.laptopOptions ? { laptopOptions: true } : {}),
    ...(options.migrationLimit ? { migrationLimit: true } : {}),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const retainedFollower = options.retainedFollower;
  const withRetainedRecovery = (state: JonesInstallPlanState): JonesInstallPlanState =>
    retainedFollower === undefined
      ? state
      : {
          ...state,
          view: { ...state.view, recoveryHistory: 1 },
          recoveryHistory: [
            {
              planId: fixtureRecoveryToken,
              revision: 2,
              targetVersion: "0.1.0-fixture.1",
              closedAt: "2026-10-27T04:00:00.000Z",
              pendingLaptop: false,
              pendingDevices: [retainedFollower],
            },
          ],
        };
  const bridge = {
    installPlan: async (
      request: Parameters<typeof fixture.request>[0],
    ): Promise<JonesInstallPlanResult> => {
      if (
        options.refuseCleanupReport &&
        request.type === "report" &&
        request.evidence.kind === "receipt" &&
        request.evidence.receipt.code === "cleanup-recovered"
      )
        return {
          state: fixture.snapshot(),
          refused: {
            code: "storage" as const,
            message: "Fixture plan storage refused the receipt.",
          },
        };
      if (request.type === "start" && retainedFollower !== undefined) {
        calls.push({ action: "fixture-start-with-retained-recovery", input: request });
        const select = request.select.filter(
          (device) => device.environmentId !== retainedFollower.environmentId,
        );
        const result = await fixture.request({ ...request, select });
        const state = withRetainedRecovery(result.state);
        if (result.refused !== undefined || select.length === request.select.length)
          return { ...result, state };
        return {
          ...result,
          state,
          applied: [
            {
              environmentId: retainedFollower.environmentId,
              result: "not-selectable",
              reason: "An earlier plan still needs recovery on this device.",
            },
          ],
        };
      }
      const result = await fixture.request(request);
      if (options.loseManualClosureReply && request.type === "close-after-manual-install")
        throw new Error("Fixture lost the closure response.");
      return { ...result, state: withRetainedRecovery(result.state) };
    },
    onInstallPlan: (listener: (state: JonesInstallPlanState) => void) =>
      fixture.onInstallPlan((state) => listener(withRetainedRecovery(state))),
    getUpdateState: async () => desktop,
    onUpdateState: (listener: (value: DesktopUpdateState) => void) => {
      updates.add(listener);
      return () => {
        updates.delete(listener);
      };
    },
  };
  const services = fixture.services(bridge);
  let refused: JonesOperationReceipt | undefined;
  let released: JonesOperationReceipt | undefined;
  let receiptRead = false;
  const startController = () =>
    startInstallPlanController(
      {
        ...services,
        confirm: async (message) => {
          const accepted = await services.confirm(message);
          return !options.declineManualClosure || !message.includes("after your manual install")
            ? accepted
            : false;
        },
        operation: async (id, command) => {
          if (
            refused === undefined &&
            command.action === "operationStart" &&
            (command.input.action.kind === "install"
              ? options.refuseFirstInstall
              : options.refuseFirstDownload)
          ) {
            if (!(await command.beforeSend?.())) throw new JonesOperationNotSentError({});
            calls.push({
              action: "fixture-host-operationStart",
              input: { environmentId: id, input: command.input },
            });
            refused = {
              protocol: 1,
              ...command.input,
              phase: "refused",
              code: "busy",
              message: "This request did not start.",
              updatedAt: new Date(services.now()).toISOString(),
            };
            return refused;
          }
          const result = await services.operation(id, command);
          if (command.action === "recoverCleanup" && options.loseCleanupReply) {
            const held = fixture
              .snapshot()
              .current?.devices.find((d) => d.environmentId === id)
              ?.operations.at(-1)?.receipt;
            if (
              held?.operationId !== command.input.operationId ||
              held.jobId !== command.input.jobId ||
              command.input.recoveryToken !== fixtureRecoveryToken
            )
              throw new Error("Fixture recovery binding changed.");
            released = {
              ...held,
              phase: "interrupted",
              code: "cleanup-recovered",
              message: "Cleanup was verified and the preparation hold was released.",
            };
            throw new Error("Fixture lost the recovery response.");
          }
          if (command.action === "operationRead" && "receipts" in result) {
            receiptRead = true;
            return {
              ...(command.input.inspectCleanup === undefined
                ? {}
                : {
                    cleanupInspection: result.cleanupInspection ?? {
                      operationId: command.input.inspectCleanup,
                      status: "eligible" as const,
                      ...(options.loseCleanupReply ? { recoveryToken: fixtureRecoveryToken } : {}),
                      ...(options.cleanupAttachmentState === undefined
                        ? {}
                        : { attachmentState: options.cleanupAttachmentState }),
                    },
                  }),
              receipts: result.receipts.map((entry) =>
                refused !== undefined && entry.operationId === refused.operationId
                  ? { ...entry, receipt: refused }
                  : released !== undefined && entry.operationId === released.operationId
                    ? { ...entry, receipt: released }
                    : entry,
              ),
            };
          }
          return result;
        },
      },
      fixture.store,
    );
  ensureNoMotionStyle();
  let controller = options.bindAfterMount ? undefined : startController();
  if (options.bindAfterMount) fixture.laptopChanged();
  fixture.store.open();
  const generation = ++sharedPanelGeneration;
  const content = (
    <div className="flex h-[640px] w-80 flex-col bg-sidebar text-sidebar-foreground" data-shell>
      <FixtureThreads />
      <footer key={generation} className="flex shrink-0 flex-col gap-2 p-2">
        {options.ui === undefined ? (
          <InstallStatusPanel store={fixture.store} />
        ) : (
          options.ui(fixture.store)
        )}
        <div data-devices>VPS · Test · Mini · Laptop</div>
      </footer>
    </div>
  );
  const reusable = options.route === undefined;
  let screen: Screen;
  if (reusable) {
    if (!sharedScreen) {
      sharedScreen = await render(content, { router: false });
    } else {
      await sharedScreen.rerender(content);
    }
    screen = sharedScreen;
  } else {
    screen = await render(content, { router: options.route ?? false });
  }
  controller ??= startController();
  await poll(() => fixture.store.get().native).not.toBeNull();
  if (options.laptopOptions)
    await poll(() => fixture.store.get().native?.view.laptopAutoInstall).toBe(1);
  const publish = async (state: DesktopUpdateState) => {
    await act(() => {
      desktop = state;
      fixture.laptopChanged();
      for (const listener of updates) listener(state);
      controller.wake();
    });
  };
  return {
    fixture,
    services,
    releaseReadback: () => released,
    bridge,
    screen,
    calls,
    controller,
    hasReadReceipt: () => receiptRead,
    desktop: () => desktop,
    publish,
    async stageLaptop() {
      const current = desktop;
      await publish({
        ...current,
        status: "downloaded",
        downloadedVersion: current.availableVersion,
        jones: { ...current.jones!, phase: "staged", stagedHandle: "fixture-laptop-stage" },
      });
    },
    async commitLaptop() {
      const current = desktop;
      await publish({
        ...current,
        status: "up-to-date",
        currentVersion: current.availableVersion!,
        jones: {
          ...current.jones!,
          phase: "committed",
          installedSource: {
            repository: "Jones-Systems/Jones-Code",
            sha: source,
            tree: "d".repeat(40),
          },
        },
      });
    },
    async [Symbol.asyncDispose]() {
      controller.close();
      if (reusable && sharedScreen === screen) {
        await sharedScreen.rerender(<div />);
      } else {
        await screen[Symbol.asyncDispose]();
      }
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }
    },
  };
}
const button = (screen: Screen, name: string) => screen.getByRole("button", { name, exact: true });
const visibleDone = (screen: Screen) =>
  [...screen.container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (node) => node.textContent === "Done" && !node.closest("[inert]"),
  );
const click = async (screen: Screen, name: string) => {
  await button(screen, name).click();
};
const confirmInline = async (screen: Screen, accept = true) => {
  await poll(() => screen.container.querySelector("[data-inline-confirm]")).not.toBeNull();
  const text = screen.container.querySelector("[data-inline-confirm]")?.textContent ?? "";
  await click(screen, accept ? "Confirm" : "Cancel");
  return text;
};
const RECEIPT_WAIT_MS = 5_000;
/** The device's context line: under its badge in a row, or the primary status of its card. */
const rowText = (screen: Screen, label: string) =>
  screen.container
    .querySelector(`[data-device-card="${label}"] [data-row-text]`)
    ?.textContent?.trim();
/** The device's plain-English status badge. */
const rowStatus = (screen: Screen, label: string) =>
  screen.container
    .querySelector(`[data-device-card="${label}"] [data-row-status]`)
    ?.textContent?.trim();
/** Opens one technical-details popover, reads it and closes it with Escape. */
async function technicalDetails(screen: Screen, label: string) {
  await screen.getByRole("button", { name: label }).click();
  const selector = `[data-install-technical-details][aria-label="${label}"]`;
  await poll(() => document.querySelector(selector)).not.toBeNull();
  const text = document.querySelector(selector)!.textContent ?? "";
  await userEvent.keyboard("{Escape}");
  await poll(() => document.querySelector(selector)).toBeNull();
  return text;
}

async function copyDiagnostic(screen: Screen, mode: "labeled" | "icon") {
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  try {
    const copyLabel = /^(Copy status|Copied)$/;
    const copy = screen
      .getByRole("button", { name: copyLabel })
      .filter({ hasText: mode === "labeled" ? copyLabel : /^$/ });
    await expect.element(copy).toHaveAttribute("data-copy-install-status", mode);
    await copy.click();
    await expect.element(copy).toHaveAttribute("aria-label", "Copied");
    expect(clipboard).toHaveBeenCalledTimes(1);
    const output = clipboard.mock.calls.at(-1)?.[0];
    expect(output).toContain("# Jones Code Install Status");
    expect(output).not.toContain("recoveryToken");
    expect(output).not.toContain("stagedHandle");
    return output!;
  } finally {
    clipboard.mockRestore();
  }
}

it.each(["page", "sidebar"] as const)(
  "copies overview and Laptop reports in the %s layout",
  async (layout) => {
    await using world = await setup({
      ui: (store) => <InstallStatusPanel store={store} layout={layout} />,
    });
    const { screen } = world;
    const output = await copyDiagnostic(screen, layout === "page" ? "labeled" : "icon");
    expect(output).toContain("Scope: Overview (preview)");
    expect(output).toContain('"scope": "overview"');
    expect(output).toContain("t3 jones updates inspect");
    await click(screen, "Laptop update details");
    const detail = await copyDiagnostic(screen, "labeled");
    expect(detail).toContain("Scope: Laptop (preview)");
    expect(detail).toContain('"scope": "device"');
    expect(detail).toContain('"siblings":');
    if (layout === "sidebar")
      expect(await copyDiagnostic(screen, "icon")).toContain("Scope: Laptop (preview)");
  },
);

// These use real browser interactions and the real pure model/runner against scripted receipts.
// They cannot qualify native installs, host worker exit, Electron IPC or publication.
describe("Install status receipt fixture", () => {
  it("applies device selection after Install Status renders before its controller binds", async () => {
    await using world = await setup({ bindAfterMount: true });
    await click(world.screen, "Edit");
    await world.screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(world.screen, "Done");
    await expect.element(button(world.screen, "Download on Laptop")).toBeEnabled();
    expect(world.fixture.store.get().previewSelection.map((device) => device.label)).toEqual([
      "VPS",
    ]);
    expect(world.fixture.snapshot().current).toBeNull();
  });

  it("starts Laptop and skips a stale selection held in Recovery history", async () => {
    const vps = FIXTURE_HOSTS[0]!;
    const mini = FIXTURE_HOSTS[1]!;
    await using world = await setup({ retainedFollower: vps });
    const { screen, fixture, calls } = world;
    const previewSelection = fixture.store
      .get()
      .devices.filter(
        ({ environmentId }) =>
          environmentId === vps.environmentId || environmentId === mini.environmentId,
      )
      .flatMap((device) => selectionFor(device) ?? []);
    expect(previewSelection.map((device) => device.label)).toEqual(["VPS", "Mini"]);
    await act(() => fixture.store.update({ previewSelection }));
    expect(fixture.store.get().native?.recoveryHistory?.[0]).toMatchObject({
      pendingLaptop: false,
      pendingDevices: [vps],
    });

    await click(screen, "Edit");
    const vpsCheckbox = screen.getByRole("checkbox", { name: "Include VPS" });
    await expect.element(vpsCheckbox).toBeDisabled();
    await expect
      .element(vpsCheckbox)
      .toHaveAccessibleDescription("Review this device in Recovery history first.");
    await expect
      .element(screen.getByText("Review this device in Recovery history first.", { exact: true }))
      .toBeVisible();
    await click(screen, "All");
    await expect.element(vpsCheckbox).not.toBeChecked();
    await expect.element(screen.getByRole("checkbox", { name: "Include Mini" })).toBeChecked();
    await click(screen, "Cancel");

    await click(screen, "Download on Laptop");
    const notice = screen.getByRole("status").filter({ hasText: "Skipped VPS" });
    await expect.element(notice).toBeVisible();
    await expect
      .element(notice)
      .toHaveTextContent(
        "Laptop download started. Skipped VPS. An earlier plan still needs recovery on this device. Review Recovery history for the skipped devices.",
      );
    expect(calls.filter(({ action }) => action === "fixture-start-with-retained-recovery")).toEqual(
      [
        {
          action: "fixture-start-with-retained-recovery",
          input: expect.objectContaining({
            type: "start",
            select: previewSelection,
            laptop: { action: "download" },
          }),
        },
      ],
    );
    expect(calls.filter(({ action }) => action === "fixture-laptop-download")).toHaveLength(1);
    expect(fixture.snapshot().current?.devices.map((device) => device.label)).toEqual(["Mini"]);
    expect(fixture.store.get().previewSelection).toEqual([]);
  });

  it("stops local scheduling and reconciles exact earlier recovery with a newer plan open", async () => {
    await using world = await setup({ recoveryHistory: true });
    const { screen, fixture, calls } = world;
    await click(screen, "Download on Laptop");
    await poll(() => fixture.snapshot().current?.laptop.operations.at(-1)?.result?.status).toBe(
      "running",
    );
    const first = fixture.snapshot().current!;
    expect(first.laptop.gate).toBeUndefined();
    await act(() => {
      fixture.showcaseRecoveryHistory();
    });
    const hostEffects = () =>
      calls.filter(({ action }) =>
        /^fixture-host-operation(Start|Stop|Fence)$|^fixture-host-recoverCleanup$/.test(action),
      );
    const before = hostEffects().length;
    await click(screen, "Stop scheduling this plan");
    const stopPrompt = await confirmInline(screen);
    await poll(() => fixture.store.get().historyPlanId).toBe(first.planId);
    expect(fixture.snapshot().current).toBeNull();
    expect(hostEffects()).toHaveLength(before);
    expect(stopPrompt).toContain("Already-issued work may finish");
    expect(calls.filter(({ action }) => action === "fixture-review")).toHaveLength(0);
    expect(fixture.snapshot().recoveryHistory?.[0]).toMatchObject({
      planId: first.planId,
      pendingLaptop: true,
      pendingDevices: [{ label: "VPS" }, { label: "Mini" }, { label: "Test" }],
    });
    await click(screen, "Laptop update details");
    expect(screen.container.textContent).toContain("Recovery pending");
    await act(() => fixture.confirmRetainedLaptop(first.planId));
    await click(screen, "Refresh now");
    expect(screen.container.textContent).toContain("Running a different build");
    await click(screen, "Back to all devices");
    const previous = world.desktop();
    await world.publish({
      ...previous,
      status: "available",
      availableVersion: "0.1.0-fixture.3",
      jones: {
        ...previous.jones!,
        phase: "available",
        provenance: {
          ...previous.jones!.provenance!,
          sourceSha: "f".repeat(40),
          version: "0.1.0-fixture.3",
        },
      },
    });
    await click(screen, "Back to available update");
    await click(screen, "Download on Laptop");
    await poll(() => fixture.snapshot().current?.target.sourceSha).toBe("f".repeat(40));
    const newer = fixture.snapshot().current!;
    expect(newer.planId).not.toBe(first.planId);
    expect(newer.devices).toHaveLength(0);
    await screen.getByText("Recovery history", { exact: true }).click();
    await click(screen, `Recovery for ${first.target.version}`);
    await poll(() => fixture.store.get().historyPlan?.planId).toBe(first.planId);
    expect(screen.container.textContent).toContain("Setup unconfirmed");
    const old = (await fixture.request({ type: "read-history", planId: first.planId }))
      .historyPlan!;
    const test = old.devices.find((device) => device.label === "Test")!.operations[0]!.receipt!;
    const mini = old.devices.find((device) => device.label === "Mini")!.operations[0]!.receipt!;

    await click(screen, "Test update details");
    await act(() => fixture.setHostReachability("Test", false));
    await click(screen, "Check update outcome");
    await poll(() => screen.container.textContent).toContain("Could not refresh Test");
    expect(
      fixture.store.get().historyPlan?.devices.find((d) => d.label === "Test")?.operations[0]
        ?.receipt?.phase,
    ).toBe("accepted");
    await act(() => {
      fixture.setHostReachability("Test", true);
      fixture.publishHostReceipt({
        ...test,
        phase: "completed",
        updateId: test.operationId,
        updatedAt: new Date(world.services.now()).toISOString(),
        outcome: {
          status: "committed",
          fromVersion: previous.currentVersion,
          targetVersion: first.target.version,
        },
      });
    });
    await click(screen, "Check update outcome");
    await poll(() => screen.container.textContent).toContain(
      "Checked the launcher on Test and saved the exact receipt.",
    );
    expect(screen.container.textContent).toContain("Running this update's build");
    expect(await technicalDetails(screen, "Technical details for Test")).toContain(
      first.target.version,
    );
    expect(
      fixture.store.get().historyPlan?.devices.find((d) => d.label === "Test")?.operations[0]
        ?.receipt?.phase,
    ).toBe("completed");

    await click(screen, "Back to all devices");
    await click(screen, "VPS update details");
    await act(() => fixture.confirmRetainedSetup(first.planId));
    await click(screen, "Check setup status");
    await poll(() => screen.container.textContent).toContain(
      "Saved the exact setup confirmation for VPS.",
    );
    expect(calls.some(({ action }) => action === "fixture-host-planDirective")).toBe(false);

    await click(screen, "Back to all devices");
    await click(screen, "Mini update details");
    await act(() => fixture.setHostPermission("Mini", false));
    await expect.element(button(screen, "Inspect cleanup")).toBeDisabled();
    expect(screen.container.textContent).toContain("This session cannot change updates.");
    await act(() => fixture.setHostPermission("Mini", true));
    await click(screen, "Inspect cleanup");
    await click(screen, "Recover cleanup");
    await confirmInline(screen);
    await poll(() => screen.container.textContent).toContain(
      "The exact receipt is saved in this plan.",
    );
    expect(hostEffects()).toHaveLength(before + 1);
    expect(hostEffects().at(-1)?.input).toMatchObject({
      environmentId: mini.environmentId,
      input: { operationId: mini.operationId, jobId: mini.jobId },
    });
    expect(fixture.snapshot().current?.planId).toBe(newer.planId);
    expect(fixture.snapshot().current?.devices).toEqual([]);
    expect(
      calls
        .filter(
          ({ action, input }) =>
            action === "fixture-installPlan" && (input as { type?: string }).type === "report",
        )
        .every(({ input }) => (input as { planId: string }).planId === first.planId),
    ).toBe(true);
    await click(screen, "Back to all devices");
    await click(screen, "Back to current update");
    expect(
      screen.container.querySelector("[data-install-status]")?.getAttribute("data-plan-id"),
    ).toBe(newer.planId);
  });

  it("selects exact outstanding recovery attempts while a newer plan is current", async () => {
    await using world = await setup({ recoveryHistory: true });
    const { screen, fixture, controller, services, calls } = world;
    await act(() => fixture.showcaseRecoveryHistory());
    controller.close();
    const baseline = fixture.snapshot();
    const base = baseline.current!;
    const mini = base.devices.find((device) => device.label === "Mini")!;
    const cleanup = mini.operations[0]!;
    const cleanupReceipt = cleanup.receipt!;
    const environmentId = mini.environmentId;
    const leaseUntil = new Date(services.now() + 60_000).toISOString();
    const stopId = "35000000-0000-4000-8000-000000000001";
    const transferId = "35000000-0000-4000-8000-000000000002";
    const installId = "35000000-0000-4000-8000-000000000003";
    const transfer: JonesInstallPlanHostOperation = {
      ...cleanup,
      operationId: transferId,
      request: {
        kind: "operation-start",
        input: {
          environmentId,
          operationId: transferId,
          action: cleanupReceipt.action,
          expectedInstalledSource: cleanupReceipt.expectedInstalledSource,
          correlation: { planId: base.planId, deviceKey: environmentId },
        },
      },
    };
    if (transfer.request.kind !== "operation-start") throw new Error("Expected a transfer.");
    const transferReceipt: JonesOperationReceipt = {
      ...transfer.request.input,
      protocol: 1,
      phase: "running",
      acceptedAt: base.createdAt,
      updatedAt: base.createdAt,
    };
    const installInput = {
      ...transfer.request.input,
      operationId: installId,
      action: {
        kind: "install" as const,
        stagedHandle: "earlier-stage",
        targetSource: base.target.sourceSha,
        currentVersion: baseline.laptop.activeVersion ?? "0.1.0-fixture.1",
      },
    };
    const installReceipt: JonesOperationReceipt = {
      ...transferReceipt,
      ...installInput,
      code: "launcher-unconfirmed",
    };
    let archived: JonesInstallPlan = {
      ...base,
      revision: 7,
      dismissedAt: base.createdAt,
      devices: [
        {
          ...mini,
          operations: [
            {
              ...cleanup,
              step: "install",
              operationId: installId,
              request: { kind: "operation-start", input: installInput },
              receipt: installReceipt,
            },
            cleanup,
            { ...transfer, receipt: transferReceipt },
          ],
        },
      ],
    };
    let newer = { ...base, planId: stopId, devices: [], revision: 1 };
    const state = () => ({
      ...baseline,
      current: newer,
      last: archived,
      documentRevision: 100 + newer.revision + archived.revision,
      recoveryHistory: [
        {
          planId: archived.planId,
          revision: archived.revision,
          targetVersion: archived.target.version,
          closedAt: archived.createdAt,
          pendingLaptop: false,
          pendingDevices: [{ environmentId, label: "Mini" }],
        },
      ],
    });
    const replaceOperation = (
      operationId: string,
      update: (item: JonesInstallPlanHostOperation) => JonesInstallPlanHostOperation,
    ) => {
      const member = archived.devices[0]!;
      archived = {
        ...archived,
        revision: archived.revision + 1,
        devices: [
          {
            ...member,
            operations: member.operations.map((item) =>
              item.operationId === operationId ? update(item) : item,
            ),
          },
        ],
      };
    };
    const unbind = bindInstallPlanServices(
      {
        ...services,
        bridge: {
          ...world.bridge,
          installPlan: async (request): Promise<JonesInstallPlanResult> => {
            if (request.type === "read-history") {
              expect(request.planId).toBe(archived.planId);
              return { state: state(), historyPlan: archived };
            }
            if (request.type === "claim") {
              expect(request).toMatchObject({
                type: "claim",
                step: "stop",
                planId: archived.planId,
                environmentId,
                operationId: transferId,
                expectedRevision: 7,
              });
              replaceOperation(transferId, (item) => ({
                ...item,
                stop: {
                  stopId,
                  lease: { claimant: request.claimant, reservedAt: base.createdAt, leaseUntil },
                },
              }));
              return {
                state: state(),
                grant: {
                  planId: archived.planId,
                  environmentId,
                  operationId: transferId,
                  step: "stop",
                  leaseUntil,
                  request: {
                    kind: "operation-stop",
                    input: { environmentId, operationId: transferId, stopId },
                  },
                },
              };
            }
            if (request.type === "report" && request.evidence.kind === "receipt") {
              expect(request.planId).toBe(archived.planId);
              const { receipt } = request.evidence;
              replaceOperation(request.operationId, (item) => ({ ...item, receipt }));
            }
            return { state: state() };
          },
        },
        stop: async (id, command) => {
          expect(await command.beforeSend?.()).toBe(true);
          calls.push({ action: "multi-attempt-stop", input: { id, ...command.input } });
          return { ...transferReceipt, phase: "stopped" };
        },
        operation: async (id, command) => {
          calls.push({ action: command.action, input: { id, ...command.input } });
          if (command.action === "operationRead") {
            const operationId = command.input.operationIds[0]!;
            return {
              receipts: [
                {
                  operationId,
                  receipt: operationId === installId ? installReceipt : cleanupReceipt,
                },
              ],
              ...(command.input.inspectCleanup === cleanup.operationId
                ? {
                    cleanupInspection: {
                      operationId,
                      status: "eligible",
                      recoveryToken: fixtureRecoveryToken,
                    },
                  }
                : {}),
            };
          }
          if (command.action === "recoverCleanup")
            return {
              recoveredCleanup: {
                ...cleanupReceipt,
                phase: "interrupted",
                code: "cleanup-recovered",
              },
            };
          throw new Error(`Unexpected command ${command.action}`);
        },
      },
      fixture.store,
    );
    try {
      await act(() => {
        fixture.store.update({
          native: state(),
          devices: services.devices(),
          desktop: world.desktop(),
        });
        fixture.store.open(true, archived.planId);
      });
      await click(screen, "Mini update details");
      const chooser = screen.getByRole("combobox", { name: "Update attempt" });
      const shownOperation = () => technicalDetails(screen, "Technical details for Mini");
      await expect.element(chooser).toHaveValue(cleanup.operationId);
      expect(await shownOperation()).toContain(cleanup.operationId);
      await expect.element(button(screen, "Inspect cleanup")).toBeEnabled();
      await act(() => {
        const select = chooser.element() as HTMLSelectElement;
        select.focus();
        select.value = transferId;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(() => {
        newer = { ...newer, revision: newer.revision + 1 };
        fixture.store.update({ native: state() });
      });
      await expect.element(chooser).toHaveFocus();
      await expect.element(chooser).toHaveValue(transferId);
      expect(await shownOperation()).toContain(transferId);
      const copied = await copyDiagnostic(screen, "icon");
      expect(copied).toContain("Scope: Mini (archive)");
      const archivedReport = JSON.parse(copied.split("```json\n")[1]!.split("\n```")[0]!);
      expect(archivedReport.device.selectedAttempt).toMatchObject({
        operationId: transferId,
        step: "download",
        receipt: { operationId: transferId },
        cleanupInspection: { status: "not_fetched" },
      });
      expect(archivedReport.device.stageTimeline.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "install", operationId: installId }),
        ]),
      );
      expect(copied).toContain(`--operation-id ${transferId}`);
      await expect.element(button(screen, "Inspect cleanup")).not.toBeInTheDocument();
      expect(screen.container.textContent).not.toContain("launcher-unconfirmed");
      await click(screen, "Stop download on Mini");
      await expect.element(chooser).toHaveValue(cleanup.operationId);
      await click(screen, "Inspect cleanup");
      await click(screen, "Recover cleanup");
      await confirmInline(screen);
      await expect.element(chooser).not.toBeInTheDocument();
      expect(await shownOperation()).toContain(installId);
      await click(screen, "Check update outcome");
      expect(calls).toContainEqual({
        action: "multi-attempt-stop",
        input: { id: environmentId, environmentId, operationId: transferId, stopId },
      });
      expect(calls).toContainEqual({
        action: "operationRead",
        input: {
          id: environmentId,
          environmentId,
          operationIds: [cleanup.operationId],
          inspectCleanup: cleanup.operationId,
        },
      });
      expect(calls).toContainEqual({
        action: "recoverCleanup",
        input: {
          id: environmentId,
          environmentId,
          operationId: cleanup.operationId,
          jobId: cleanupReceipt.jobId,
          recoveryToken: fixtureRecoveryToken,
          confirmed: true,
        },
      });
      await poll(() => calls).toContainEqual({
        action: "operationRead",
        input: {
          id: environmentId,
          environmentId,
          operationIds: [installId],
          refreshInstallOutcome: installId,
        },
      });
      expect(fixture.store.get().native?.current).toEqual(newer);
    } finally {
      unbind();
    }
  });

  it("shows the app preparation failure in the Laptop row and details after download", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await click(screen, "Download on Laptop");
    const native = fixture.store.get().native!;
    const plan = native.current!;
    const message =
      "Download finished. App preparation failed (an incomplete or unknown Mac stage needs cleanup).";
    await act(() =>
      fixture.store.update({
        native: {
          ...native,
          current: {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              operations: plan.laptop.operations.map((operation) => ({
                ...operation,
                result: { status: "failed", at: operation.requestedAt, message },
              })),
            },
          },
        },
      }),
    );
    expect(rowText(screen, "Laptop")).toBe(message);
    await click(screen, "Laptop update details");
    expect(rowText(screen, "Laptop")).toBe(message);
    expect(screen.container.textContent).not.toContain("Download didn't finish");
  });

  it("sends Laptop Stop for the displayed plan and download", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await click(screen, "Download on Laptop");
    const displayed = fixture.snapshot().current!;
    const operationId = displayed.laptop.operations.at(-1)!.operationId;
    await click(screen, "Stop download");
    expect(calls.filter(({ action }) => action === "fixture-installPlan")).toContainEqual({
      action: "fixture-installPlan",
      input: { type: "laptop", action: "stop", planId: displayed.planId, operationId },
    });
    expect(fixture.snapshot().current?.laptop.operations.at(-1)).toMatchObject({
      step: "stop",
      of: operationId,
      result: { status: "stop-requested" },
    });
  });

  it("shows unavailable Laptop verification as a pause and explains the check result", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => {
      fixture.showcaseStepProgress();
      fixture.setLaptopGatePaused(true);
    });
    expect(screen.container.textContent).toContain("Laptop verification paused");
    expect(screen.container.textContent).toContain(
      "Other devices paused · waiting for Laptop verification",
    );
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "Laptop update details");
    expect(screen.container.textContent).toContain("Could not recheck the verified Laptop build.");
    await click(screen, "Refresh now");
    expect(screen.container.textContent).toContain(
      "Checked Laptop. Could not recheck the verified Laptop build.",
    );
    await act(() => fixture.setLaptopGatePaused(false));
    await click(screen, "Back to all devices");
    expect(screen.container.textContent).toContain("Laptop verified · Others go");
  });

  it("leaves editing through device details or Cancel without saving the draft", async () => {
    await using world = await setup();
    const { screen } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Mini update details");
    expect(screen.getByRole("button", { name: "Back to all devices" }).element()).toBeDefined();
    await click(screen, "Back to all devices");
    await click(screen, "Edit");
    expect(
      screen.getByRole("checkbox", { name: "Include Mini" }).element().getAttribute("data-checked"),
    ).toBeNull();
    await click(screen, "Cancel");
    expect(screen.getByRole("button", { name: "Edit", exact: true }).element()).toBeDefined();
  });

  it("cancels the held Laptop rollout from its detail and keeps an inactive history entry", async () => {
    await using world = await setup();
    const { screen, fixture, calls, controller } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await act(() => fixture.settleLaptopStop(true));
    await click(screen, "Laptop update details");
    expect(screen.container.textContent).toContain("Install outcome unconfirmed");
    expect(rowStatus(screen, "Laptop")).toBe("Status unknown");
    // The raw code stays out of the status flow and remains copyable in details.
    expect(screen.container.textContent).not.toContain("native-unconfirmed");
    expect(await technicalDetails(screen, "Technical details for Laptop")).toContain(
      "native-unconfirmed",
    );
    await click(screen, "Check update outcome");
    expect(fixture.snapshot().current?.laptop.operations.at(-1)?.result?.status).toBe("held");
    await act(() => fixture.requireLaptopReopen());
    expect(screen.container.textContent).toContain(
      "Reopen Jones Code to check the Laptop install outcome.",
    );
    await click(screen, "Check update outcome");
    expect(screen.container.textContent).toContain(
      "Checked Laptop. Reopen Jones Code to check the Laptop install outcome.",
    );
    await click(screen, "Stop scheduling this plan");
    await confirmInline(screen);
    await poll(() => fixture.snapshot().current).toBeNull();
    expect(screen.container.querySelector("[data-plan-badge]")?.textContent).toBe("Canceled");
    expect(screen.container.textContent).toContain("Stopped early");
    expect(screen.container.textContent).toContain("Scheduling for this plan is closed");
    expect(fixture.snapshot().last?.laptop.operations.at(-1)?.result?.status).toBe("held");
    await click(screen, "Laptop update details");
    await click(screen, "Check update outcome");
    await world.commitLaptop();
    controller.wake();
    expect(calls.filter((call) => call.action === "fixture-host-operationStart")).toHaveLength(0);
  });

  it("keeps a busy refusal historical, checks it read-only, and retries only on an explicit new action", async () => {
    await using world = await setup({ refuseFirstDownload: true });
    const { screen, fixture, calls } = world;
    const receiptAt = (phase: JonesOperationReceipt["phase"]) =>
      poll(() => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase, {
        timeout: RECEIPT_WAIT_MS,
      }).toBe(phase);
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await receiptAt("refused");
    await click(screen, "Mini update details");
    expect(screen.container.textContent).toContain("Download request did not start");
    expect(screen.container.textContent).toContain("Retry download");
    const original = fixture.snapshot().current!.devices[0]!.operations.at(-1)!;
    expect(original.receipt?.acceptedAt).toBeUndefined();
    expect(original.request).toMatchObject({
      kind: "operation-start",
      input: { admission: { kind: "ordinary" } },
    });
    expect(original.receipt?.admission).toEqual({ kind: "ordinary" });
    const sent = () => calls.filter((call) => call.action === "fixture-host-operationStart");
    expect(sent()).toHaveLength(1);
    await click(screen, "Refresh now");
    await poll(world.hasReadReceipt, { timeout: RECEIPT_WAIT_MS }).toBe(true);
    expect(calls.filter((call) => call.action === "fixture-host-operationRead")).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    expect(fixture.snapshot().current!.devices[0]!.operations).toHaveLength(1);
    await click(screen, "Retry download");
    await receiptAt("running");
    const operations = fixture.snapshot().current!.devices[0]!.operations;
    expect(operations).toHaveLength(2);
    expect(operations[0]!.receipt).toEqual(original.receipt);
    expect(operations[1]!.operationId).not.toBe(original.operationId);
    expect(sent()).toHaveLength(2);
    await act(() => fixture.settleHost("Mini", "staged"));
  });

  it("reviews an already staged Laptop build without requesting another download", async () => {
    await using world = await setup();
    await world.stageLaptop();
    expect(world.fixture.snapshot().current).toBeNull();
    expect(rowStatus(world.screen, "Laptop")).toBe("Downloaded");
    expect(rowText(world.screen, "Laptop")).toBe("Ready to install");
    expect(
      [...world.screen.container.querySelectorAll("button")].some(
        (node) => node.textContent === "Download on Laptop",
      ),
    ).toBe(false);
    expect(visibleDone(world.screen)).toHaveLength(0);
    await click(world.screen, "Install on Laptop");
    await confirmInline(world.screen);
    await poll(() => world.calls.filter((c) => c.action === "fixture-laptop-install").length).toBe(
      1,
    );
    expect(world.calls.filter((c) => c.action === "fixture-review")).toHaveLength(0);
    expect(world.calls.filter((c) => c.action === "fixture-laptop-download")).toHaveLength(0);
    expect(world.calls.filter((c) => c.action === "fixture-host-operationStart")).toHaveLength(0);
    expect(world.fixture.snapshot().current?.laptop.gate).toBeUndefined();
    expect(visibleDone(world.screen)).toHaveLength(0);
  });

  it("uses one editing Done, applies its draft once, and discards a collapsed draft", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await click(screen, "Edit");
    expect(visibleDone(screen)).toHaveLength(1);
    expect(screen.container.textContent).not.toMatch(/Save/);
    expect(button(screen, "Cancel").element()).toBeDefined();
    await click(screen, "All");
    expect(fixture.store.get().previewSelection).toHaveLength(0);
    await click(screen, "None");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    expect(
      calls.filter(
        (c) => c.action === "fixture-installPlan" && (c.input as { type: string }).type === "edit",
      ),
    ).toHaveLength(0);
    await click(screen, "Done");
    expect(fixture.store.get().previewSelection.map((d) => d.label)).toEqual(["VPS"]);
    await click(screen, "Edit");
    await click(screen, "All");
    await click(screen, "Collapse Install status");
    await click(screen, "Expand Install status");
    expect(fixture.store.get().previewSelection.map((d) => d.label)).toEqual(["VPS"]);
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "Download on Laptop");
    expect(fixture.snapshot().current?.devices.map((d) => d.label)).toEqual(["VPS"]);
    expect(calls.filter((c) => c.action === "fixture-host-operationStart")).toHaveLength(0);
    await click(screen, "VPS update details");
    await click(screen, "Remove from queue");
    expect(fixture.snapshot().current?.devices[0]?.membership).toBe("removed");
    expect(calls.filter((c) => c.action === "fixture-host-operationStop")).toHaveLength(0);
  });

  it("switches between All, Laptop and one device without entering or applying Edit", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    const body = screen.container.querySelector("[data-install-body]")!;
    const hasDetails = (label: string) =>
      body.querySelector(`[aria-label="${label} update status"]`) !== null;
    const hasRow = (label: string) =>
      body.querySelector(`[aria-label="${label} update details"]`) !== null;
    const checkboxes = () => body.querySelectorAll('[role="checkbox"]');

    expect(hasRow("Laptop")).toBe(true);
    expect(hasRow("VPS")).toBe(true);
    expect(checkboxes()).toHaveLength(0);
    await click(screen, "Laptop");
    expect(hasDetails("Laptop")).toBe(true);
    expect(hasRow("VPS")).toBe(false);
    await click(screen, "VPS");
    expect(hasDetails("VPS")).toBe(true);
    expect(hasDetails("Laptop")).toBe(false);
    expect(hasRow("Mini")).toBe(false);
    await click(screen, "Back to all devices");
    expect(hasRow("Laptop")).toBe(true);
    expect(hasRow("Mini")).toBe(true);
    expect(hasDetails("VPS")).toBe(false);
    await click(screen, "Mini update details");
    expect(hasDetails("Mini")).toBe(true);
    await click(screen, "All devices");
    expect(hasDetails("Mini")).toBe(false);
    expect(checkboxes()).toHaveLength(0);
    expect(fixture.store.get().previewSelection).toHaveLength(0);

    await click(screen, "Edit");
    expect(visibleDone(screen)).toHaveLength(1);
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    expect(fixture.store.get().previewSelection).toHaveLength(0);
    await click(screen, "Done");
    expect(fixture.store.get().previewSelection.map((device) => device.label)).toEqual(["Mini"]);
    // Earlier desktops still show only the server master checkbox outside Edit.
    expect([...checkboxes()].map((el) => el.getAttribute("aria-label"))).toEqual([
      "Auto-install all when downloaded",
    ]);
    expect(visibleDone(screen)).toHaveLength(0);
  });

  it("checks installed builds, handles a lost reply, and reopens manual closure in history", async () => {
    await using world = await setup({ loseManualClosureReply: true });
    const { fixture, screen, calls } = world;
    await act(() => fixture.showcaseManualInstall());
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "I installed manually");
    const manualPrompt = await confirmInline(screen);
    await poll(() => fixture.store.get().open).toBe(false);
    expect(calls.filter((call) => call.action === "fixture-host-status-read")).toHaveLength(3);
    expect(manualPrompt).toContain("Test: Couldn’t verify running build");
    expect(calls.filter((call) => call.action === "fixture-review")).toHaveLength(0);
    expect(fixture.snapshot().last?.manualClosure?.laptop.version).toBe("0.1.0-manual.3");
    expect(
      calls.some((call) => /^fixture-host-operation(Start|Stop|Fence)$/.test(call.action)),
    ).toBe(false);
    expect(await routeInstallStatusPill(world.bridge, world.desktop(), false)).toBe("opened");
    await click(screen, "Last update");
    await expect.element(screen.getByText("Closed after manual install")).toBeVisible();
    await expect.element(screen.getByText("VPS: 0.1.0-manual.3 (1111111)")).toBeVisible();
    await click(screen, "Back to available update");
    expect(screen.container.querySelector("[data-plan-preview]")).not.toBeNull();
  });

  it("keeps the stale plan when manual closure is declined", async () => {
    await using world = await setup({ declineManualClosure: true });
    const { fixture, screen } = world;
    await act(() => fixture.showcaseManualInstall());
    const planId = fixture.snapshot().current?.planId;
    await click(screen, "I installed manually");
    await confirmInline(screen, false);
    await expect
      .element(screen.getByRole("button", { name: "I installed manually" }))
      .toBeEnabled();
    expect(fixture.snapshot().current?.planId).toBe(planId);
    expect(fixture.snapshot().last).toBeNull();
  });

  it("finishes Laptop-only, reserves the header slot, dismisses, reopens read-only and previews a newer build", async () => {
    await using world = await setup();
    const { fixture, screen, calls } = world;
    const threads = screen.container.querySelector<HTMLElement>("[data-threads]")!;
    expect(threads.scrollHeight).toBeGreaterThan(threads.clientHeight);
    const panel = screen.container.querySelector("[data-install-status]")!;
    expect(
      panel.compareDocumentPosition(screen.container.querySelector("[data-devices]")!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "Install on Laptop");
    const laptopPrompt = await confirmInline(screen);
    expect(laptopPrompt).toContain("restart Jones Code");
    expect(calls.filter((c) => c.action === "fixture-review")).toHaveLength(0);
    await click(screen, "Collapse Install status");
    const rects = () =>
      ["[data-install-title]", "[data-install-chevron]"].map((selector) => {
        const rect = screen.container.querySelector(selector)!.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      });
    const before = rects();
    const slot = screen.container.querySelector<HTMLElement>("[data-install-done-slot]")!;
    expect(slot.hasAttribute("inert")).toBe(true);
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(getComputedStyle(slot).visibility).toBe("hidden");
    await world.commitLaptop();
    expect(visibleDone(screen)).toHaveLength(1);
    expect(rects()).toEqual(before);
    expect(slot.hasAttribute("inert")).toBe(false);
    const effectsBeforeDone = calls.filter(
      (c) => c.action.startsWith("fixture-host-") || c.action.startsWith("fixture-laptop-"),
    ).length;
    await click(screen, "Done with update plan");
    expect(fixture.snapshot().current).toBeNull();
    expect(
      calls.filter(
        (c) => c.action.startsWith("fixture-host-") || c.action.startsWith("fixture-laptop-"),
      ).length,
    ).toBe(effectsBeforeDone);
    expect(await routeInstallStatusPill(world.bridge, world.desktop(), false)).toBe(
      "last-and-check",
    );
    await click(screen, "Expand Install status");
    expect(screen.container.textContent).toContain("Last update");
    expect(screen.container.textContent).not.toContain("Download on Laptop");
    expect(visibleDone(screen)).toHaveLength(0);
    const desktop = world.desktop();
    await world.publish({
      ...desktop,
      status: "available",
      availableVersion: "0.1.0-fixture.3",
      jones: {
        ...desktop.jones!,
        phase: "available",
        provenance: {
          ...desktop.jones!.provenance!,
          sourceSha: "f".repeat(40),
          version: "0.1.0-fixture.3",
        },
      },
    });
    expect(await routeInstallStatusPill(world.bridge, world.desktop(), false)).toBe("opened");
    expect(screen.container.querySelector("[data-plan-preview]")).not.toBeNull();
    expect(fixture.store.get().previewSelection).toHaveLength(0);
  });

  it("recomputes Done for added VPS and Mini and never automatically installs their downloads", async () => {
    await using world = await setup();
    const { screen, fixture, controller, calls } = world;
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    expect(visibleDone(screen)).toHaveLength(1);
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    controller.wake();
    await poll(
      () =>
        fixture.snapshot().current?.devices.length === 2 &&
        fixture
          .snapshot()
          .current?.devices.every((d) => d.operations.at(-1)?.receipt?.phase === "running"),
    ).toBe(true);
    expect(visibleDone(screen)).toHaveLength(0);
    await act(() => fixture.settleHost("VPS", "staged"));
    await act(() => fixture.settleHost("Mini", "staged"));
    expect(visibleDone(screen)).toHaveLength(0);
    expect(
      calls.filter(
        (c) =>
          c.action === "fixture-host-operationStart" &&
          (c.input as { input: { action: { kind: string } } }).input.action.kind === "install",
      ),
    ).toHaveLength(0);
    await click(screen, "VPS update details");
    await click(screen, "Install on VPS");
    const vpsPrompt = await confirmInline(screen);
    expect(vpsPrompt).toContain("Install source");
    expect(vpsPrompt).toContain("VPS");
    await act(() => fixture.settleHost("VPS", "committed"));
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "Mini");
    await click(screen, "Install on Mini");
    const miniPrompt = await confirmInline(screen);
    expect(miniPrompt).toContain("Mini");
    await act(() => fixture.settleHost("Mini", "committed"));
    expect(visibleDone(screen)).toHaveLength(1);
    expect(calls.filter((c) => c.action === "fixture-review")).toHaveLength(0);
  });

  it("shows Stop requested until the exact stopped or held receipt, with no Retry or Done while held", async () => {
    await using world = await setup();
    const { screen, fixture, controller, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    controller.wake();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");
    const displayed = fixture.snapshot().current!;
    const device = displayed.devices[0]!;
    const operationId = device.operations.at(-1)!.operationId;
    await click(screen, "VPS update details");
    await click(screen, "Stop download on VPS");
    expect(screen.container.textContent).toContain("Stop requested");
    expect(visibleDone(screen)).toHaveLength(0);
    expect(calls.filter((c) => c.action === "fixture-host-operationStop")).toHaveLength(1);
    expect(calls).toContainEqual(
      expect.objectContaining({
        action: "fixture-installPlan",
        input: expect.objectContaining({
          type: "claim",
          step: "stop",
          planId: displayed.planId,
          environmentId: device.environmentId,
          operationId,
        }),
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        action: "fixture-host-operationStop",
        input: {
          environmentId: device.environmentId,
          input: expect.objectContaining({ operationId }),
        },
      }),
    );
    await act(() => fixture.settleHost("VPS", "held"));
    expect(rowStatus(screen, "VPS")).toBe("Needs review");
    expect(rowText(screen, "VPS")).toBe("Stop not confirmed");
    expect(screen.container.textContent).not.toContain("unreaped");
    expect(await technicalDetails(screen, "Technical details for VPS")).toContain(operationId);
    expect(screen.container.textContent).not.toContain("Retry");
    expect(visibleDone(screen)).toHaveLength(0);
    const sent = calls.filter((c) => c.action === "fixture-host-operationStart").length;
    expect(screen.container.textContent).toContain("The host has yet to confirm the outcome");
    await click(screen, "Check update outcome");
    expect(calls.filter((c) => c.action === "fixture-host-operationStart")).toHaveLength(sent);
    await act(() => fixture.settleHost("VPS", "stopped"));
    expect(rowStatus(screen, "VPS")).toBe("Stopped");
    expect(rowText(screen, "VPS")).toBe("Nothing installed");
    expect(visibleDone(screen)).toHaveLength(1);
  });

  it.each([
    {
      attachmentState: "legacy",
      refuseCleanupReport: false,
      copy: "Inspection found that cleanup can proceed. Recover cleanup may eject an unmounted disk image before releasing the hold.",
    },
    {
      attachmentState: "absent",
      refuseCleanupReport: true,
      copy: "Inspection confirmed the prior disk image is absent. Click Recover cleanup to release the hold.",
    },
    {
      attachmentState: "attached",
      refuseCleanupReport: false,
      copy: "The leftover disk image is still attached but unmounted. Click Recover cleanup to eject it and release the hold.",
    },
    {
      attachmentState: "mounted",
      refuseCleanupReport: false,
      copy: "The leftover disk image is still mounted at its private staging path. Click Recover cleanup to unmount and eject it and release the hold.",
    },
  ] as const)(
    "describes $attachmentState cleanup and reads back the exact Mini recovery without retry",
    async ({ attachmentState, refuseCleanupReport, copy }) => {
      await using world = await setup({
        loseCleanupReply: true,
        refuseCleanupReport,
        ...(attachmentState === "legacy" ? {} : { cleanupAttachmentState: attachmentState }),
      });
      const { screen, fixture, controller, calls } = world;
      await click(screen, "Edit");
      await screen.getByRole("checkbox", { name: "Include Mini" }).click();
      await click(screen, "Done");
      await click(screen, "Download on Laptop");
      await world.stageLaptop();
      await click(screen, "Install on Laptop");
      await confirmInline(screen);
      await world.commitLaptop();
      controller.wake();
      await poll(
        () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
      ).toBe("running");
      await act(() => fixture.settleHost("Mini", "held", "cleanup-unconfirmed"));
      await click(screen, "Mini update details");
      const held = fixture.snapshot().current!.devices[0]!.operations.at(-1)!.receipt!;
      const first = calls.length;
      await click(screen, "Inspect cleanup");
      await expect.element(screen.getByText(copy)).toBeVisible();
      expect(calls.slice(first).filter(({ action }) => action.startsWith("fixture-host-"))).toEqual(
        [
          {
            action: "fixture-host-operationRead",
            input: {
              environmentId: held.environmentId,
              input: {
                environmentId: held.environmentId,
                operationIds: [held.operationId],
                inspectCleanup: held.operationId,
              },
            },
          },
        ],
      );
      expect(fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt).toEqual(held);
      if (!refuseCleanupReport) {
        const copied = await copyDiagnostic(screen, "labeled");
        expect(copied).toContain("Cleanup unconfirmed");
        expect(copied).toContain(held.operationId);
        expect(copied).toContain('"status": "eligible"');
        expect(copied).not.toContain(fixtureRecoveryToken);
      }
      const confirmStart = calls.length;
      await click(screen, "Recover cleanup");
      const cleanupPrompt = await confirmInline(screen);
      if (refuseCleanupReport) {
        await poll(() => screen.container.textContent).toContain(
          "The host released the cleanup hold. Check the update outcome to refresh this plan.",
        );
        expect(fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt).toEqual(held);
      } else {
        await poll(
          () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt,
        ).toMatchObject({
          operationId: held.operationId,
          jobId: held.jobId,
          phase: "interrupted",
          code: "cleanup-recovered",
        });
      }
      const recoveryCalls = calls
        .slice(confirmStart)
        .filter(({ action }) => action === "fixture-review" || action.startsWith("fixture-host-"));
      expect(recoveryCalls.map(({ action }) => action)).toEqual([
        "fixture-host-recoverCleanup",
        "fixture-host-operationRead",
      ]);
      expect(cleanupPrompt).toContain(held.operationId);
      if (attachmentState === "mounted")
        expect(cleanupPrompt).toContain(
          "Unmount and eject the disk image at its private staging path",
        );
      expect(recoveryCalls[0]?.input).toEqual({
        environmentId: held.environmentId,
        input: {
          environmentId: held.environmentId,
          operationId: held.operationId,
          jobId: held.jobId,
          recoveryToken: fixtureRecoveryToken,
          confirmed: true,
          ...(attachmentState === "mounted" ? { confirmedAttachmentState: "mounted" } : {}),
        },
      });
      expect(recoveryCalls[1]?.input).toEqual({
        environmentId: held.environmentId,
        input: { environmentId: held.environmentId, operationIds: [held.operationId] },
      });
      if (!refuseCleanupReport) {
        const released = world.releaseReadback();
        expect(released).toBeDefined();
        await act(() => fixture.publishHostReceipt(released!));
        const hostStarts = () =>
          calls.filter(({ action }) => action === "fixture-host-operationStart");
        expect(hostStarts()).toHaveLength(1);
        await click(screen, "Retry download");
        await poll(() => hostStarts().length).toBe(2);
        const operations = fixture.snapshot().current!.devices[0]!.operations;
        expect(operations).toHaveLength(2);
        expect(operations[0]?.receipt).toEqual(released);
        expect(operations[1]?.operationId).not.toBe(held.operationId);
      }
    },
  );

  it("offers Retry install for a refused VPS install and reviews the same stage with a fresh ID", async () => {
    // Cross a millisecond boundary on every read to exercise receipt timestamp ordering.
    let now = Date.parse("2026-10-23T10:00:00.000Z");
    await using world = await setup({ refuseFirstInstall: true, now: () => now++ });
    const { screen, fixture, controller, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    controller.wake();
    const operations = () => fixture.snapshot().current?.devices[0]?.operations;
    await poll(() => operations()?.at(-1)?.receipt?.phase).toBe("running");
    await act(() => fixture.settleHost("VPS", "staged"));
    await click(screen, "VPS update details");
    await click(screen, "Install on VPS");
    await confirmInline(screen);
    await poll(() => operations()?.at(-1)?.receipt?.phase).toBe("refused");
    const refused = operations()!.at(-1)!;
    const staged = operations()![0]!.receipt!;
    expect(staged.staged).toBeDefined();
    await act(() =>
      fixture.publishHostReceipt({
        ...staged,
        staged: { ...staged.staged!, stagedHandle: "different-stage" },
      }),
    );
    expect(screen.container.textContent).not.toContain("Retry install");
    await act(() => fixture.publishHostReceipt(staged));
    const startCount = calls.filter(
      ({ action }) => action === "fixture-host-operationStart",
    ).length;
    expect(startCount).toBe(2);
    const beforeRetry = calls.length;
    await click(screen, "Retry install");
    const retryPrompt = await confirmInline(screen);
    expect(retryPrompt).toContain("Install source");
    await poll(() => operations()?.at(-1)?.receipt?.phase).toBe("running");
    const retry = operations()!.at(-1)!;
    expect(retry.operationId).not.toBe(refused.operationId);
    expect(retry.receipt?.action).toEqual(refused.receipt?.action);
    expect(retry.receipt!.acceptedAt).toBe(retry.receipt!.updatedAt);
    expect(calls.filter(({ action }) => action === "fixture-host-operationStart")).toHaveLength(
      startCount + 1,
    );
    expect(
      calls
        .slice(beforeRetry)
        .filter(
          ({ action }) => action === "fixture-review" || action === "fixture-host-operationStart",
        )
        .map(({ action }) => action),
    ).toEqual(["fixture-host-operationStart"]);
    const beforeCheck = calls.length;
    await click(screen, "Refresh now");
    await poll(
      () =>
        calls
          .slice(beforeCheck)
          .find(
            ({ action, input }) =>
              action === "fixture-host-operationRead" &&
              JSON.stringify(input).includes("refreshInstallOutcome"),
          )?.input,
    ).toEqual({
      environmentId: retry.receipt!.environmentId,
      input: {
        environmentId: retry.receipt!.environmentId,
        operationIds: [retry.operationId],
        refreshInstallOutcome: retry.operationId,
      },
    });
    expect(calls.filter(({ action }) => action === "fixture-host-operationStart")).toHaveLength(
      startCount + 1,
    );
  });

  it("Done finishes an already-running retained stage and allows a new plan", async () => {
    await using world = await setup();
    const { screen, fixture, controller, services, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");
    await act(() => fixture.settleHost("VPS", "staged"));
    controller.close();
    const devices = () =>
      services.devices().map((device) => ({
        ...device,
        observation: {
          ...device.observation,
          state: {
            ...device.observation.state!,
            installedSource: {
              repository: "Jones-Systems/Jones-Code" as const,
              sha: source,
              tree: "d".repeat(40),
            },
          },
        },
      }));
    const unbind = bindInstallPlanServices(
      {
        ...services,
        devices,
        readStatus: async (id) =>
          devices().find((device) => device.environmentId === id)?.observation.state ?? null,
      },
      fixture.store,
    );
    try {
      await act(() => fixture.store.update({ devices: devices() }));
      expect(visibleDone(screen)).toHaveLength(1);
      const before = calls.length;
      await click(screen, "Done with update plan");
      await poll(() => fixture.snapshot().current).toBeNull();
      expect(
        calls
          .slice(before)
          .filter((c) => c.action === "fixture-installPlan")
          .map((c) => (c.input as { type: string }).type),
      ).toEqual(["read", "end", "dismiss"]);
      expect(fixture.store.get().open).toBe(false);
      const previous = fixture.snapshot().last!;
      const started = await fixture.request({
        type: "start",
        origin: "update-button",
        target: previous.target,
        select: [],
      });
      expect(started.refused).toBeUndefined();
      expect(started.state.current?.planId).not.toBe(previous.planId);
    } finally {
      unbind();
    }
  });

  it("keeps unsupported devices out and uses a neutral dashed separator before and after Laptop verification", async () => {
    const oldClass = document.documentElement.className;
    const oldStyle = document.documentElement.style.cssText;
    const oldTheme = document.documentElement.getAttribute("data-theme-id");
    document.documentElement.classList.add("dark");
    applyThemePalette("t3-chat", "dark");
    try {
      await using world = await setup();
      const { fixture, screen } = world;
      await act(() => fixture.setSupported("Test", false));
      await click(screen, "Edit");
      expect(
        screen.container
          .querySelector('[role="checkbox"][aria-label="Include Test"]')
          ?.getAttribute("aria-disabled"),
      ).toBe("true");
      await click(screen, "All");
      await click(screen, "Done");
      expect(fixture.store.get().previewSelection.map((d) => d.label)).toEqual(["VPS", "Mini"]);
      const gate = screen.container.querySelector<HTMLElement>("[data-install-gate]")!;
      const before = getComputedStyle(gate);
      expect(before.borderTopStyle).toBe("dashed");
      // Match the app's contrast-adjusted border token rather than the raw palette value.
      const probe = document.createElement("div");
      probe.style.borderTop = "1px dashed var(--color-sidebar-border)";
      gate.append(probe);
      const neutralBorder = getComputedStyle(probe).borderTopColor;
      expect(before.borderTopColor).toBe(neutralBorder);
      probe.remove();
      const neutral = before.color;
      await click(screen, "Edit");
      await click(screen, "None");
      await click(screen, "Done");
      await click(screen, "Download on Laptop");
      await world.stageLaptop();
      await click(screen, "Install on Laptop");
      await confirmInline(screen);
      await world.commitLaptop();
      expect(screen.container.textContent).toContain("Laptop verified · Others go");
      const verifiedGate = screen.container.querySelector<HTMLElement>("[data-install-gate]")!;
      const verified = getComputedStyle(verifiedGate);
      expect(verified.color).toBe(neutral);
      expect(verified.borderTopStyle).toBe("dashed");
      expect(verified.borderTopColor).toBe(neutralBorder);
      expect(screen.container.querySelector('[role="progressbar"]')).toBeNull();
    } finally {
      document.documentElement.className = oldClass;
      document.documentElement.style.cssText = oldStyle;
      if (oldTheme === null) document.documentElement.removeAttribute("data-theme-id");
      else document.documentElement.setAttribute("data-theme-id", oldTheme);
    }
  });

  it("hands Update Everything hosts to membership visibly before any host dispatch", async () => {
    await using world = await setup();
    const results = await act(() => handOffJonesTargets(FIXTURE_HOSTS));
    expect(results.map((r) => [r.label, r.message])).toEqual(
      FIXTURE_HOSTS.map((h) => [h.label, "Handed to Install status"]),
    );
    expect(world.fixture.snapshot().current?.origin).toBe("update-everything");
    expect(world.fixture.snapshot().current?.devices.map((d) => d.label)).toEqual([
      "VPS",
      "Mini",
      "Test",
    ]);
    expect(world.calls.filter((c) => c.action === "fixture-host-operationStart")).toHaveLength(0);
    expect(world.calls.filter((c) => c.action === "fixture-laptop-download")).toHaveLength(1);
  });
});

/** Manual refresh timers: `fire` runs every due refresh wait but never a refresh timeout. */
function manualTimers() {
  const timers = new Map<number, { run: () => void; ms: number }>();
  let next = 0;
  return {
    setTimer: (run: () => void, ms: number) => {
      timers.set(++next, { run, ms });
      return next;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    fire() {
      const due = [...timers].filter(([, timer]) => timer.ms !== STATUS_POLL_CADENCE.timeoutMs);
      for (const [id] of due) timers.delete(id);
      for (const [, timer] of due) timer.run();
    },
    /** Pending refresh timeouts, which `fire` leaves alone. */
    timeouts: () =>
      [...timers.values()].filter((timer) => timer.ms === STATUS_POLL_CADENCE.timeoutMs).length,
    fireTimeouts() {
      const due = [...timers].filter(([, timer]) => timer.ms === STATUS_POLL_CADENCE.timeoutMs);
      for (const [id] of due) timers.delete(id);
      for (const [, timer] of due) timer.run();
    },
  };
}

/** Records every service call the poller makes, so a test can prove a tick only reads. */
function recordingServices(services: InstallPlanServices) {
  const effects: string[] = [];
  const recorded: InstallPlanServices = {
    ...services,
    bridge: {
      ...services.bridge,
      installPlan: async (request) => {
        effects.push(`installPlan:${request.type}`);
        return services.bridge.installPlan!(request);
      },
    },
    observe: (id) => {
      effects.push(`observe:${id}`);
      return services.observe(id);
    },
    operation: (id, command) => {
      effects.push(
        `operation:${command.action}${"refreshInstallOutcome" in command.input ? ":outcome" : ""}`,
      );
      return services.operation(id, command);
    },
    legacy: (id, request) => {
      effects.push(`legacy:${request.action}`);
      return services.legacy(id, request);
    },
    stop: (id, command) => {
      effects.push("stop");
      return services.stop(id, command);
    },
    host: (id, request) => {
      effects.push(`host:${request.action}`);
      return services.host(id, request);
    },
    confirm: (message) => {
      effects.push("confirm");
      return services.confirm(message);
    },
  };
  return { services: recorded, effects };
}

describe("Install status automatic refresh", () => {
  it("counts failed enrollment reads without marking the live host unreachable", async () => {
    await using world = await setup();
    const { screen, fixture, services } = world;
    const mini = FIXTURE_HOSTS.find((host) => host.label === "Mini")!.environmentId;
    const timers = manualTimers();
    let fleetFailed = true;
    const poller = startInstallStatusPoller(
      {
        ...services,
        observe: async (id) => {
          const device = await services.observe(id);
          if (id !== mini || !fleetFailed) return device;
          const { fleetStatus: _fleet, ...live } = device;
          return {
            ...live,
            observation: { ...live.observation, heardAt: services.now() },
            fleetStatusState: "failed",
          };
        },
      },
      {
        store: fixture.store,
        attention: () => true,
        subscribeAttention: () => () => {},
        subscribeOnline: () => () => {},
        poller: { ...timers, random: () => 0.5 },
      },
    );
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await act(() => timers.fire());
        await poll(() => fixture.store.get().pollHealth[mini]?.failures).toBe(attempt);
      }
      await poll(() => rowStatus(screen, "Mini")).toBe("Can't verify");
      expect(rowText(screen, "Mini")).toBe(
        "Device is online, but couldn't read its update enrollment status. Choose Refresh now.",
      );
      expect(screen.container.textContent).not.toContain(
        "Fresh operations and enrollment capability are required.",
      );
      await click(screen, "Mini update details");
      expect(await technicalDetails(screen, "Technical details for Mini")).toContain(
        "enrollment_read_failed · Active since",
      );
      expect(await copyDiagnostic(screen, "labeled")).toContain('"code": "enrollment_read_failed"');
      fleetFailed = false;
      await act(() => timers.fire());
      await poll(() => fixture.store.get().pollHealth[mini]?.failures).toBe(0);
      const output = await copyDiagnostic(screen, "labeled");
      expect(output).toContain('"lastBlocked": {');
      expect(output).toContain('"code": "enrollment_read_failed"');
      expect(output).toContain('"clearedAt":');
      expect(await technicalDetails(screen, "Technical details for Mini")).toContain(
        "enrollment_read_failed · Cleared at",
      );
    } finally {
      poller.close();
    }
  });

  it("reads an active device's ledger operation without a click and never mutates", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");
    const { services, effects } = recordingServices(fixture.services(world.bridge));
    const timers = manualTimers();
    const poller = startInstallStatusPoller(services, {
      store: fixture.store,
      attention: () => true,
      subscribeAttention: () => () => {},
      subscribeOnline: () => () => {},
      poller: { ...timers, random: () => 0.5 },
    });
    try {
      const reads = () => calls.filter((c) => c.action === "fixture-host-operationRead").length;
      const before = reads();
      const started = calls.filter((c) => c.action === "fixture-host-operationStart").length;
      await act(() => timers.fire());
      await poll(reads).toBeGreaterThan(before);
      await poll(() => effects.includes("operation:operationRead")).toBe(true);
      const allowed = /^(observe:|operation:operationRead$|installPlan:(read|report)$)/;
      expect(effects.filter((effect) => !allowed.test(effect))).toEqual([]);
      expect(calls.filter((c) => c.action === "fixture-host-operationStart")).toHaveLength(started);
    } finally {
      poller.close();
    }
  });

  it("shows Can't reach after three failed refreshes and clears it on the next success", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    const mini = FIXTURE_HOSTS.find((h) => h.label === "Mini")!.environmentId;
    const base = fixture.services(world.bridge);
    let failing = true;
    const timers = manualTimers();
    const poller = startInstallStatusPoller(
      {
        ...base,
        observe: async (id) => {
          if (failing && id === mini) throw new Error("Mini is unreachable.");
          return base.observe(id);
        },
      },
      {
        store: fixture.store,
        attention: () => true,
        subscribeAttention: () => () => {},
        subscribeOnline: () => () => {},
        poller: { ...timers, random: () => 0.5 },
      },
    );
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await act(() => timers.fire());
        await poll(() => fixture.store.get().pollHealth[mini]?.failures).toBe(attempt);
      }
      await poll(() => rowStatus(screen, "Mini")).toBe("Can't reach");
      expect(rowText(screen, "Mini")).toMatch(/^Last heard /);
      failing = false;
      await act(() => timers.fire());
      await poll(() => fixture.store.get().pollHealth[mini]?.failures).toBe(0);
      await poll(() => screen.container.textContent).not.toContain("Can't reach");
    } finally {
      poller.close();
    }
  });

  it("keeps a host reachable when its operation read times out behind the queue but the stream is fresh", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");
    const mini = FIXTURE_HOSTS.find((h) => h.label === "Mini")!.environmentId;
    const base = fixture.services(world.bridge);
    const timers = manualTimers();
    const poller = startInstallStatusPoller(
      {
        ...base,
        // The status stream keeps hearing Mini; only the queued operation read never answers.
        observe: async (id) => {
          const device = await base.observe(id);
          return { ...device, observation: { ...device.observation, heardAt: base.now() } };
        },
        operation: (id, command) =>
          id === mini && command.action === "operationRead"
            ? new Promise<never>(() => {})
            : base.operation(id, command),
      },
      {
        store: fixture.store,
        attention: () => true,
        subscribeAttention: () => () => {},
        subscribeOnline: () => () => {},
        poller: { ...timers, random: () => 0.5 },
      },
    );
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await act(() => timers.fire());
        await poll(() => timers.timeouts()).toBeGreaterThan(0);
        await poll(async () => {
          await act(() => timers.fireTimeouts());
          return fixture.store.get().pollHealth[mini]?.failures;
        }).toBe(attempt);
      }
      expect(fixture.store.get().pollHealth[mini]?.failures).toBe(3);
      expect(screen.container.textContent).not.toContain("Can't reach");
      expect(
        screen.container
          .querySelector('[data-device-card="Mini"] [data-liveness]')
          ?.getAttribute("data-liveness"),
      ).toBe("live");
    } finally {
      poller.close();
    }
  });
});

describe("Install status join checks", () => {
  it.each(["stale", "loading"] as const)(
    "Refresh now re-reads enrollment after a direct status read on a %s host",
    async (freshness) => {
      await using world = await setup();
      const { screen, fixture, controller, services } = world;
      controller.close();
      const fresh = services.devices().find(({ label }) => label === "Mini")!;
      const { fleetStatus, ...device } = fresh;
      const initial: InstallStatusDevice = {
        ...device,
        observation: { state: freshness === "stale" ? fresh.observation.state : null, freshness },
        fleetStatusState: "pending",
      };
      const observe = vi.fn<InstallPlanServices["observe"]>(async (_id, options) =>
        options?.observation === undefined ? initial : { ...initial, fleetStatusState: "failed" },
      );
      const unbind = bindInstallPlanServices({ ...services, observe }, fixture.store);
      try {
        await act(() => fixture.store.update({ devices: [initial] }));
        await click(screen, "Mini update details");
        await click(screen, "Refresh now");
        await poll(() => fixture.store.get().error).toBe(
          "Refreshed Mini's version, but couldn't read its update enrollment status.",
        );
        expect(observe).toHaveBeenNthCalledWith(1, initial.environmentId);
        expect(observe).toHaveBeenNthCalledWith(2, initial.environmentId, {
          observation: expect.objectContaining({
            freshness: "fresh",
            state: fresh.observation.state,
          }),
        });
        expect(fixture.store.get().devices[0]).toMatchObject({
          directStatus: true,
          observation: { freshness: "fresh" },
          fleetStatusState: "failed",
        });
        observe.mockResolvedValue({
          ...fresh,
          fleetStatus: fleetStatus ?? null,
          fleetStatusState: "ready",
        });
        await click(screen, "Refresh now");
        await poll(() => fixture.store.get().error).toBe("Refreshed Mini.");
        expect(fixture.store.get().devices[0]?.fleetStatusState).toBe("ready");
      } finally {
        unbind();
      }
    },
  );

  it("shows a pending permission check as Checking access", async () => {
    await using world = await setup();
    const { screen, fixture, controller, services } = world;
    controller.close();
    const device = services.devices().find(({ label }) => label === "Mini")!;
    await act(() =>
      fixture.store.update({
        devices: [{ ...device, canOperate: false, sessionAccess: "checking" }],
      }),
    );
    await poll(() => rowStatus(screen, "Mini")).toBe("Checking access");
    expect(rowText(screen, "Mini")).toBe(
      "Checking your permission to update this device. This refreshes automatically.",
    );
    expect(screen.container.textContent).not.toContain("This session cannot change updates.");
  });
});

describe("Install status step progress", () => {
  it("shows running-source proof alongside an unconfirmed launcher until the exact outcome arrives", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await act(() => fixture.showcaseStepProgress(true));
    const device = fixture.snapshot().current!.devices.find((row) => row.label === "VPS")!;
    const operationId = device.operations[0]!.operationId;
    expect(rowText(screen, "VPS")).toBe("Install outcome unconfirmed · step 5 of 7");
    expect(screen.container.textContent).toContain("Running the selected source");
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "VPS update details");
    expect(
      screen.container.querySelector('[data-step-status="unconfirmed"]')?.textContent,
    ).toContain("The launcher reported no outcome for this install.");
    await click(screen, "Check update outcome");
    expect(calls).toContainEqual({
      action: "fixture-host-operationRead",
      input: {
        environmentId: device.environmentId,
        input: {
          environmentId: device.environmentId,
          operationIds: [operationId],
          refreshInstallOutcome: operationId,
        },
      },
    });
    expect(screen.container.textContent).toContain(
      "Checked VPS. Its install outcome is still unconfirmed.",
    );
    await act(() => fixture.settleHost("VPS", "committed"));
    expect(rowStatus(screen, "VPS")).toBe("Updated");
    expect(rowText(screen, "VPS")).toBe("Verified on this build");
    expect(screen.container.querySelector('[data-step-status="unconfirmed"]')).toBeNull();
  });

  it("keeps the launcher outcome check available after Done archives the verified build", async () => {
    await using world = await setup();
    const { screen, fixture, controller } = world;
    await act(() => fixture.showcaseStepProgress());
    controller.close();
    const current = fixture.snapshot().current!;
    const vps = current.devices.find((device) => device.label === "VPS")!;
    const attempt = vps.operations[0]!;
    await act(() => {
      fixture.store.update({
        native: {
          ...fixture.snapshot(),
          last: {
            ...current,
            dismissedAt: current.createdAt,
            devices: [
              {
                ...vps,
                verifiedElsewhere: {
                  version: current.target.version,
                  observedAt: Date.parse(current.createdAt),
                },
                operations: [
                  { ...attempt, receipt: { ...attempt.receipt!, code: "launcher-unconfirmed" } },
                ],
              },
            ],
          },
        },
      });
      fixture.store.open(true);
    });
    await click(screen, "VPS update details");
    await expect
      .element(screen.getByRole("button", { name: "Check update outcome" }))
      .toBeEnabled();
    expect(screen.container.textContent).toContain("launcher outcome remains unconfirmed");
  });

  it("keeps cleanup inspection available in the cancelled plan's history", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await act(() => fixture.showcaseSourceProof());
    await click(screen, "Stop scheduling this plan");
    await confirmInline(screen);
    expect(fixture.snapshot().current).toBeNull();
    expect(fixture.snapshot().last?.cancelled).toBe(true);
    await click(screen, "Studio update details");
    expect(rowText(screen, "Studio")).toBe("Cleanup unconfirmed · Recovery pending");
    await click(screen, "Inspect cleanup");
    await poll(() => screen.container.textContent).toContain(
      "Inspection found that cleanup can proceed. Recover cleanup may eject an unmounted disk image before releasing the hold.",
    );
    expect(calls.some(({ action }) => action === "fixture-host-operationStart")).toBe(false);
  });

  it("keeps source proof above attempt progress and dates cached proof", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => fixture.showcaseSourceProof());
    expect(rowStatus(screen, "VPS")).toBe("Up to date");
    expect(rowText(screen, "VPS")).toBe("Already on this build");
    expect(rowStatus(screen, "Mini")).toBe("Up to date");
    expect(rowStatus(screen, "Test")).toBe("Didn't update");
    expect(rowText(screen, "Test")).toBe("Not updated");
    const test = screen.container
      .querySelector('[aria-label="Test update details"]')!
      .closest("li");
    expect(test?.textContent).toContain("Last confirmed running the selected source · 5m ago");
    expect(rowText(screen, "Studio")).toBe("Cleanup unconfirmed");
    expect(visibleDone(screen)).toHaveLength(0);
    await click(screen, "VPS update details");
    const detail = screen.container.querySelector('[aria-label="VPS update status"]')!;
    expect(detail.textContent).toContain("This plan's attempt: Not updated");
    expect(detail.textContent).not.toContain("cleanup-recovered");
    expect(await technicalDetails(screen, "Technical details for VPS")).toContain(
      "cleanup-recovered",
    );
    expect(detail.querySelectorAll("[data-step-status]")).toHaveLength(2);
    expect(screen.container.textContent).not.toContain("Target build is running");
  });

  it("shows one glanceable line per device and a summary of active work", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => fixture.showcaseStepProgress());
    await poll(() => rowText(screen, "VPS")).toMatch(/^Preparing 3 of 7 · 1:4[0-5]$/);
    expect(rowText(screen, "Mini")).toBe("Install failed at step 3 of 7");
    expect(rowStatus(screen, "Test")).toBe("Downloading");
    expect(rowText(screen, "Test")).toMatch(/^(6:59|7:0[0-3])$/);
    expect(rowStatus(screen, "Studio")).toBe("Can't reach");
    expect(rowText(screen, "Studio")).toBe("Last heard 18m ago");
    expect(screen.container.textContent).toContain("No progress for 4m");
    expect(screen.container.textContent).toContain("2 installing · 1 downloading · 0 of 4 done");
    // Only running rows mount a timer; the failed and unreachable rows do not.
    expect(screen.container.querySelectorAll("[data-row-text] [data-elapsed]")).toHaveLength(2);
  });

  it("shows a transfer's byte count as it moves, stalls and resumes", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => fixture.showcaseStepProgress());
    const moving = {
      receivedBytes: 142 * 1024 ** 2,
      totalBytes: 269 * 1024 ** 2,
      bytesPerSecond: 768 * 1024,
      stalled: false,
    };
    await act(() => fixture.sampleShowcaseDownload(moving));
    expect(rowText(screen, "Test")).toContain("142 MB of 269 MB, 768 KB/s");
    expect(screen.container.textContent).not.toContain("No progress for 4m");
    await act(() =>
      fixture.sampleShowcaseDownload({ ...moving, bytesPerSecond: 0, stalled: true }),
    );
    expect(rowText(screen, "Test")).toContain("No data for 30+ seconds");
    await click(screen, "Test update details");
    const detail = screen.container.querySelector('[aria-label="Test update status"]')!;
    expect(detail.textContent).toContain("No data for 30+ seconds");
    await act(() => fixture.sampleShowcaseDownload({ ...moving, receivedBytes: 149 * 1024 ** 2 }));
    expect(detail.textContent).toContain("149 MB of 269 MB, 768 KB/s");
    expect(detail.textContent).not.toContain("No data for 30+ seconds");
  });

  it("lists steps with durations, a live timer for the current step and the failure", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => fixture.showcaseStepProgress());
    await click(screen, "VPS update details");
    const detail = screen.container.querySelector<HTMLElement>('[aria-label="VPS update status"]')!;
    const steps = [...detail.querySelectorAll<HTMLElement>("[data-step-status]")];
    expect(steps.map((step) => step.dataset.stepStatus)).toEqual([
      "done",
      "done",
      "current",
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    expect(steps[0]!.textContent).toContain("Mark running threads");
    expect(steps[0]!.textContent).toContain("0:20");
    const timer = () => steps[2]!.querySelector("[data-elapsed]")?.textContent;
    const first = timer();
    expect(first).toMatch(/^1:4[0-5]$/);
    await poll(timer, { timeout: 4_000 }).not.toBe(first);
    expect(detail.textContent).toMatch(/Last heard \d+s ago/);
    expect(detail.querySelector('input[aria-label="Operation ID"]')).toBeNull();
    expect(await technicalDetails(screen, "Technical details for VPS")).toContain("Operation ID");
    expect(detail.textContent).toContain("Refresh now");

    await click(screen, "Mini");
    const failed = screen.container.querySelector<HTMLElement>(
      '[aria-label="Mini update status"]',
    )!;
    const failedStep = failed.querySelector<HTMLElement>('[data-step-status="failed"]')!;
    expect(failedStep.textContent).toContain("Check startup readiness");
    expect(failedStep.textContent).toContain("did not report ready within 60 seconds");
    expect(failed.querySelectorAll("[data-elapsed]")).toHaveLength(0);
  });
});

describe("Install status stage timeline", () => {
  const stageTab = (detail: Element, key: string) =>
    detail.querySelector<HTMLElement>(`[role="tab"][data-stage-chip="${key}"]`)!;

  it("switches stage chips by click and arrow keys, and names the stages a device skipped", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await act(() => fixture.showcaseStepProgress());
    await click(screen, "VPS update details");
    const detail = screen.container.querySelector<HTMLElement>('[aria-label="VPS update status"]')!;
    expect(detail.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe(
      "Update stages",
    );
    expect(detail.querySelectorAll('[role="tab"]')).toHaveLength(3);
    // The running stage is selected, and only its steps show.
    expect(stageTab(detail, "install").getAttribute("aria-selected")).toBe("true");
    expect(stageTab(detail, "install").dataset.stageStatus).toBe("active");
    expect(stageTab(detail, "install").querySelector("[data-elapsed]")).not.toBeNull();
    expect(stageTab(detail, "setup").dataset.stageStatus).toBe("skipped");
    expect(stageTab(detail, "download").dataset.stageStatus).toBe("skipped");
    expect(detail.querySelectorAll("[data-step-status]")).toHaveLength(7);

    stageTab(detail, "install").focus();
    await userEvent.keyboard("{ArrowLeft}");
    await poll(() => stageTab(detail, "download").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(stageTab(detail, "download"));
    expect(detail.querySelector('[role="tabpanel"]')?.textContent).toBe("Already staged");
    expect(detail.querySelectorAll("[data-step-status]")).toHaveLength(0);
    await userEvent.keyboard("{ArrowLeft}");
    await poll(() => stageTab(detail, "setup").getAttribute("aria-selected")).toBe("true");
    expect(detail.querySelector('[role="tabpanel"]')?.textContent).toBe("Not needed");
    await userEvent.keyboard("{End}");
    await poll(() => stageTab(detail, "install").getAttribute("aria-selected")).toBe("true");
    expect(detail.querySelectorAll("[data-step-status]")).toHaveLength(7);
    await userEvent.click(stageTab(detail, "download"));
    expect(detail.querySelector('[role="tabpanel"]')?.textContent).toBe("Already staged");
  });

  it("derives setup from the plan while the host has yet to confirm it", async () => {
    await using world = await setup();
    const { screen, fixture, controller, services } = world;
    await act(() => fixture.showcaseStepProgress());
    controller.close();
    const current = fixture.snapshot().current!;
    const vps = current.devices.find((device) => device.label === "VPS")!;
    const directiveId = "35000000-0000-4000-8000-0000000000aa";
    const at = (offsetMs: number) => new Date(services.now() + offsetMs).toISOString();
    await act(() => {
      fixture.store.update({
        native: {
          ...fixture.snapshot(),
          current: {
            ...current,
            devices: current.devices.map((device) =>
              device.environmentId !== vps.environmentId
                ? device
                : {
                    ...device,
                    route: "follower-operations" as const,
                    operations: [
                      {
                        step: "directive" as const,
                        operationId: directiveId,
                        lease: {
                          claimant: "window:a",
                          reservedAt: at(-30_000),
                          leaseUntil: at(300_000),
                        },
                        request: {
                          kind: "plan-directive" as const,
                          input: {
                            environmentId: vps.environmentId,
                            enrollmentId: "35000000-0000-4000-8000-0000000000bb",
                            directiveId,
                            expectedDirectiveId: null,
                            repository: current.target.repository,
                            targetSource: current.target.sourceSha,
                            targetTree: current.target.sourceTree,
                          },
                        },
                      },
                    ],
                  },
            ),
          },
        },
      });
    });
    await click(screen, "VPS update details");
    const detail = screen.container.querySelector<HTMLElement>('[aria-label="VPS update status"]')!;
    expect(stageTab(detail, "setup").getAttribute("aria-selected")).toBe("true");
    const steps = [...detail.querySelectorAll<HTMLElement>("[data-step-status]")];
    expect(steps.map((step) => step.dataset.stepStatus)).toEqual(["done", "current", "pending"]);
    expect(steps.map((step) => step.querySelector("span + span")?.textContent)).toEqual([
      "Setup sent to VPS",
      "Waiting for VPS to confirm",
      "Host applies setup",
    ]);
    expect(steps[1]!.querySelector("[data-elapsed]")).not.toBeNull();
    expect(detail.querySelector("[data-setup-wait]")?.textContent).toMatch(
      /^Last heard \d+s ago · Request expires in \d+:\d{2}$/,
    );
  });
});

/** The sidebar panel beside a main area that shows the full page on its route. */
function RoutedInstallStatus({ store }: { readonly store: InstallStatusStore }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <>
      <div data-sidebar-slot>
        <InstallStatusSidebar store={store} />
      </div>
      {pathname === INSTALL_STATUS_PATH ? (
        <InstallStatusPage store={store} />
      ) : (
        <p data-thread-view>{pathname}</p>
      )}
    </>
  );
}

/** Stops scheduling a running plan, leaving it as the canceled last update and in Recovery history. */
async function stopIntoRecoveryHistory(world: Awaited<ReturnType<typeof setup>>) {
  const { screen, fixture } = world;
  await click(screen, "Download on Laptop");
  await poll(() => fixture.snapshot().current?.laptop.operations.at(-1)?.result?.status).toBe(
    "running",
  );
  const first = fixture.snapshot().current!;
  await act(() => {
    fixture.showcaseRecoveryHistory();
  });
  await click(screen, "Stop scheduling this plan");
  await confirmInline(screen);
  await poll(() => fixture.store.get().historyPlanId).toBe(first.planId);
  await poll(() => fixture.snapshot().recoveryHistory?.[0]?.planId).toBe(first.planId);
  return first;
}

describe("Install status full page", () => {
  it("expands from the compact panel, shows every plan view and returns to the thread", async () => {
    await using world = await setup({
      recoveryHistory: true,
      route: "/environment-1/thread-1",
      ui: (store) => <RoutedInstallStatus store={store} />,
    });
    const { screen, fixture } = world;
    const stopTracking = startMainAppLocationTracking(screen.router!);
    try {
      await stopIntoRecoveryHistory(world);

      const expand = screen.getByRole("button", { name: "Open Install status full view" });
      await expect.element(expand).toBeVisible();
      await expand.click();
      await poll(() => screen.router!.state.location.pathname).toBe(INSTALL_STATUS_PATH);
      // The compact panel steps aside, so only one Install status view is mounted.
      expect(screen.container.querySelectorAll("[data-install-expand]")).toHaveLength(0);
      const pageView = screen.container.querySelector("[data-install-status-page]")!;
      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Install status" }))
        .toBeVisible();

      const plans = screen.getByRole("navigation", { name: "Update plans" });
      await expect.element(plans.getByRole("button", { name: /Last update/ })).toBeVisible();
      await expect.element(plans).toHaveTextContent("Available updateLast updateCanceled");
      const recovery = pageView.querySelector("details")!;
      expect(recovery.open).toBe(true);
      expect(recovery.textContent).toContain("Recovery history");
      expect(recovery.textContent).toMatch(/needs review on Laptop, VPS, Mini, Test/);

      // Last update and Recovery history each select their plan in the page view.
      const entryPlan = fixture.snapshot().recoveryHistory![0]!.planId;
      await screen.getByRole("button", { name: /^Recovery for / }).click();
      await poll(() => fixture.store.get().historyPlanId).toBe(entryPlan);
      await plans.getByRole("button", { name: /Last update/ }).click();
      await poll(() => fixture.store.get().showLast).toBe(true);

      await screen.getByRole("button", { name: "Back to thread" }).click();
      await poll(() => screen.router!.state.location.pathname).toBe("/environment-1/thread-1");
      await expect
        .element(screen.getByRole("button", { name: "Open Install status full view" }))
        .toBeVisible();
    } finally {
      stopTracking();
    }
  });

  it("lists every started stage expanded with its operation ID in technical details", async () => {
    await using world = await setup({
      route: "/environment-1/thread-1",
      ui: (store) => <RoutedInstallStatus store={store} />,
    });
    const { screen, fixture } = world;
    const stopTracking = startMainAppLocationTracking(screen.router!);
    try {
      await act(() => fixture.showcaseStepProgress());
      await screen.getByRole("button", { name: "Open Install status full view" }).click();
      await poll(() => screen.router!.state.location.pathname).toBe(INSTALL_STATUS_PATH);
      await click(screen, "VPS update details");
      const pageView = screen.container.querySelector("[data-install-status-page]")!;
      expect(pageView.querySelectorAll('[role="tablist"]')).toHaveLength(0);
      const install = pageView.querySelector<HTMLElement>('[data-stage-section="install"]')!;
      expect(install.querySelectorAll("[data-step-status]")).toHaveLength(7);
      expect(install.dataset.stageStatus).toBe("active");
      // Stages the device never needed fold into one muted line instead of empty sections.
      expect(pageView.querySelectorAll("[data-stage-section]")).toHaveLength(1);
      expect(pageView.querySelector("[data-stage-folded]")?.textContent).toBe(
        "Setup not needed · Download already staged",
      );
      const operationId = fixture
        .snapshot()
        .current!.devices.find((device) => device.label === "VPS")!.operations[0]!.operationId;
      expect(await technicalDetails(screen, "Technical details for VPS Install stage")).toContain(
        operationId,
      );
    } finally {
      stopTracking();
    }
  });

  it("jumps from a held device straight to its Recovery history plan with its details open", async () => {
    await using world = await setup({ recoveryHistory: true });
    const { screen, fixture } = world;
    const first = await stopIntoRecoveryHistory(world);
    await act(() => fixture.store.open());
    const vps = FIXTURE_HOSTS[0]!;
    await poll(() => rowStatus(screen, "VPS")).toBe("Needs review");
    expect(rowText(screen, "VPS")).toBe(
      "Review an older update in Recovery history before joining",
    );

    await screen.getByRole("button", { name: "Review VPS in Recovery history" }).click();
    expect(fixture.store.get()).toMatchObject({
      showLast: true,
      historyPlanId: first.planId,
      focusEnvironmentId: vps.environmentId,
    });
    await expect
      .element(screen.getByRole("button", { name: "Technical details for VPS" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "VPS update details" }))
      .toHaveAttribute("aria-expanded", "true");

    // One framed card: the name appears once, with its details button and badge on that line.
    const card = screen.container.querySelector('[data-device-card="VPS"][data-device-detail]')!;
    const heading = card.querySelectorAll("[data-detail-heading]");
    expect(heading).toHaveLength(1);
    expect(heading[0]!.textContent).toBe("VPSNeeds review");
    expect(heading[0]!.querySelector('[aria-label="Technical details for VPS"]')).not.toBeNull();
    // Why it needs review sits in a warning callout; what each action does sits in the help box.
    const callout = card.querySelector('[data-callout="warning"]')!;
    expect(callout.textContent).toContain("void it so a delayed copy can never apply later");
    expect(card.querySelector("[data-detail-actions]")?.textContent).toContain("Void old setup");
    const help = card.querySelector("[data-recovery-help]")!.textContent;
    expect(help).toContain("Check setup status asks the device whether that old setup ever ran");
    expect(help).toContain("Void old setup tells the device to reject that old");
    expect(card.textContent).not.toMatch(/fenc/i);
  });

  it("gives the compact summary its own line so the header never clips it", async () => {
    await using world = await setup({ recoveryHistory: true });
    const { screen } = world;
    await stopIntoRecoveryHistory(world);
    const summary = screen.container.querySelector<HTMLElement>(
      "[data-install-header] [data-install-summary]",
    )!;
    expect(summary.textContent).toBe("Stopped early · 4 need review");
    const title = screen.container.querySelector("[data-install-title]")!.getBoundingClientRect();
    expect(summary.getBoundingClientRect().top).toBeGreaterThanOrEqual(title.bottom);
    expect(summary.scrollWidth).toBeLessThanOrEqual(summary.clientWidth);
    // Each Recovery history entry carries its own status badge.
    const entry = screen.container.querySelector("[data-recovery-entry]")!;
    expect(entry.querySelector("[data-tone]")?.textContent).toBe("Needs review");
  });
});

describe("Install status technical details", () => {
  it("keeps operation IDs out of the status view and copies them by pointer and keyboard", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await click(screen, "Download on Laptop");
    await poll(() => fixture.snapshot().current?.laptop.operations.at(-1)?.result?.status).toBe(
      "running",
    );
    const operationId = fixture.snapshot().current!.laptop.operations.at(-1)!.operationId;
    await click(screen, "Laptop update details");
    expect(screen.container.textContent).not.toContain(operationId);

    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      const trigger = screen.getByRole("button", { name: "Technical details for Laptop" });
      (trigger.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const selector =
        '[data-install-technical-details][aria-label="Technical details for Laptop"]';
      await poll(() => document.querySelector(selector)).not.toBeNull();
      const details = document.querySelector(selector)!;
      expect(details.textContent).toContain(operationId);
      expect(details.textContent).toContain(source);

      const copy = details.parentElement!.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy Operation ID"]',
      )!;
      copy.focus();
      await userEvent.keyboard("{Enter}");
      await poll(() => writeText.mock.calls.at(-1)?.[0]).toBe(operationId);
      await poll(() => copy.dataset.copied).toBe("true");

      const copyTarget = details.parentElement!.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy Target source"]',
      )!;
      await userEvent.click(copyTarget);
      await poll(() => writeText.mock.calls.at(-1)?.[0]).toBe(source);

      await userEvent.keyboard("{Escape}");
      await poll(() => document.querySelector(selector)).toBeNull();
      // Escape closes only the popover; the panel and Laptop details stay open.
      await expect
        .element(screen.getByRole("button", { name: "Technical details for Laptop" }))
        .toBeVisible();
    } finally {
      writeText.mockRestore();
    }
  });
});

describe("Install status scrollbars", () => {
  it("hides vertical scrollbars on sidebar and full-page containers while keeping them scrollable", async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1000, 480);

    await using sidebarWorld = await setup();
    await act(() => sidebarWorld.fixture.showcaseStepProgress());
    await click(sidebarWorld.screen, "VPS update details");
    const sidebarBody =
      sidebarWorld.screen.container.querySelector<HTMLElement>("[data-install-body]")!;
    expect(getComputedStyle(sidebarBody).scrollbarWidth).toBe("none");
    expect(sidebarBody.offsetWidth).toBe(sidebarBody.clientWidth);
    expect(sidebarBody.scrollHeight).toBeGreaterThan(sidebarBody.clientHeight);
    sidebarBody.scrollTop = 0;
    const sidebarBefore = sidebarBody.scrollTop;
    sidebarBody.scrollTop = 120;
    expect(sidebarBody.scrollTop).toBeGreaterThan(sidebarBefore);

    await using pageWorld = await setup({
      route: INSTALL_STATUS_PATH,
      ui: (store) => (
        <div className="h-64 min-h-0">
          <InstallStatusPage store={store} />
        </div>
      ),
    });
    await act(() => pageWorld.fixture.showcaseStepProgress());
    const pageMain = pageWorld.screen.container.querySelector<HTMLElement>(
      "[data-install-status-page]",
    )!;
    expect(getComputedStyle(pageMain).scrollbarWidth).toBe("none");
    expect(pageMain.offsetWidth).toBe(pageMain.clientWidth);
    expect(pageMain.scrollHeight).toBeGreaterThan(pageMain.clientHeight);
    pageMain.scrollTop = 0;
    const pageBefore = pageMain.scrollTop;
    pageMain.scrollTop = 120;
    expect(pageMain.scrollTop).toBeGreaterThan(pageBefore);
  });
});

describe("Install status inline confirmation and auto-install", () => {
  it("edits the migration limit only on Laptop's details and drops a hidden unsaved limit", async () => {
    await using world = await setup({ laptopOptions: true, migrationLimit: true });
    const { screen, fixture, calls } = world;
    const limit = screen.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" });
    const download = button(screen, "Download on Laptop");
    await expect.element(download).toBeVisible();
    await expect.element(limit).not.toBeInTheDocument();
    await click(screen, "Edit");
    await expect.element(limit).not.toBeInTheDocument();
    await click(screen, "Cancel");
    await click(screen, "Laptop");
    await expect.element(limit).toHaveValue(900);
    for (const invalid of ["", "0", "5.5", "1801"]) {
      await limit.fill(invalid);
      await expect.element(limit).toHaveAttribute("aria-invalid", "true");
      await expect.element(download).toBeDisabled();
    }
    // Leaving Laptop's details discards the invalid draft instead of hiding it.
    await click(screen, "All devices");
    await expect.element(limit).not.toBeInTheDocument();
    await expect.element(download).toBeEnabled();
    await click(screen, "Laptop");
    await expect.element(limit).toHaveValue(900);
    await limit.fill("437");
    await download.click();
    await poll(() => fixture.snapshot().current?.laptop.migrationSeconds).toBe(437);
    expect(
      calls.find(
        (c) => c.action === "fixture-installPlan" && (c.input as { type: string }).type === "start",
      )?.input,
    ).toMatchObject({
      laptop: { action: "download", migrationSeconds: 437 },
    });
    await world.stageLaptop();
    // Starting the plan replaces the preview, which reopens on All devices.
    await click(screen, "Laptop");
    const install = button(screen, "Install on Laptop");
    await expect.element(install).toBeVisible();
    await limit.fill("1");
    await expect.element(install).toBeDisabled();
    await click(screen, "Cancel");
    await expect.element(limit).toHaveValue(437);
    await expect.element(install).toBeEnabled();
    await limit.fill("1");
    await click(screen, "All devices");
    await expect.element(install).toBeEnabled();
    await expect.element(button(screen, "Edit")).toBeEnabled();
    await click(screen, "Laptop");
    await expect.element(limit).toHaveValue(437);
    await limit.fill("1800");
    await expect.element(install).toBeDisabled();
    await click(screen, "Save limit");
    await poll(() => fixture.snapshot().current?.laptop.migrationSeconds).toBe(1800);
    await expect.element(install).toBeEnabled();
    expect(fixture.snapshot().current?.laptop.autoInstall).not.toBe(true);
  });

  it.each([false, true])(
    "leaves an untouched migration limit to native admission (CLI %s)",
    async (cli) => {
      await using world = await setup({ laptopOptions: true, migrationLimit: true });
      const { screen, fixture, calls } = world;
      const limit = screen.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" });
      await click(screen, "Laptop");
      const setCli = async (migrationSeconds: number, laptopArtifactId: number) => {
        await act(async () => {
          await fixture.request({
            type: "set-migration-limit",
            target: { ...targetForDesktop(world.desktop())!, laptopArtifactId },
            environmentId: fixture.snapshot().laptop.environmentId!,
            expectedDocumentRevision: 0,
            expectedGeneration: fixture.snapshot().laptop.activeGeneration!,
            migrationSeconds,
          });
        });
        // A CLI change replaces the reviewed preview, which reopens on All devices.
        await click(screen, "Laptop");
      };
      if (cli) {
        await setCli(444, 9002);
        await expect.element(limit).toHaveValue(900);
        await setCli(663, 9001);
        await expect.element(limit).toHaveValue(663);
        await limit.fill("321");
        await setCli(765, 9001);
        await expect.element(limit).toHaveValue(765);
      }
      await click(screen, "Download on Laptop");
      await poll(() => fixture.snapshot().current).not.toBeNull();
      const request = calls.find(
        (c) => c.action === "fixture-installPlan" && (c.input as { type: string }).type === "start",
      )?.input as { laptop: unknown };
      expect(request.laptop).toEqual({ action: "download" });
      expect(fixture.snapshot().current?.laptop.migrationSeconds).toBe(cli ? 765 : undefined);
    },
  );

  it("explains the migration limit behind an info button on Laptop's details", async () => {
    await using world = await setup({ laptopOptions: true, migrationLimit: true });
    const { screen } = world;
    const limit = screen.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" });
    const info = screen.getByRole("button", { name: "About the Laptop migration limit" });
    const explanation = "Allow 1–1800 whole seconds for startup, including migrations.";
    const popup = () =>
      document.querySelector("[data-migration-limit-explanation]")?.textContent ?? null;
    const laptopCard = () =>
      screen.container.querySelector('[data-device-card="Laptop"][data-device-detail]');
    await expect.element(button(screen, "Download on Laptop")).toBeVisible();
    await expect.element(limit).not.toBeInTheDocument();
    await expect.element(info).not.toBeInTheDocument();
    await click(screen, "Laptop");
    await expect.element(limit).toHaveValue(900);
    await expect.element(info).toBeVisible();
    expect(document.body.textContent).not.toContain(explanation);
    expect(limit.element().getAttribute("aria-describedby")).toBeNull();

    await info.hover();
    await poll(popup).toContain(explanation);
    await poll(popup).toContain("The limit never increases automatically.");
    // Moving the pointer well away from the trigger and its popup closes a hover-opened popover.
    await screen.getByText("Fixture thread 1", { exact: true }).hover();
    await poll(popup).toBeNull();

    await info.click();
    await poll(popup).toContain(explanation);
    await userEvent.keyboard("{Escape}");
    await poll(popup).toBeNull();
    expect(laptopCard()).not.toBeNull();
    await expect.element(limit).toBeVisible();

    (info.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await poll(popup).toContain(explanation);
    await userEvent.keyboard("{Escape}");
    await poll(popup).toBeNull();
    expect(laptopCard()).not.toBeNull();

    await limit.fill("0");
    const alert = screen.getByRole("alert").filter({ hasText: "Enter a whole number" });
    await expect.element(alert).toHaveTextContent("Enter a whole number from 1 to 1800.");
    const describedBy = limit.element().getAttribute("aria-describedby");
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      "Enter a whole number from 1 to 1800.",
    );
    expect(document.body.textContent).not.toContain(explanation);
    await click(screen, "All devices");
    await expect.element(limit).not.toBeInTheDocument();
    await expect.element(info).not.toBeInTheDocument();
  });

  it.each(["sidebar", "page"] as const)(
    "keeps the restart warning out of All and Laptop details (%s)",
    async (layout) => {
      await using world = await setup({
        laptopOptions: true,
        migrationLimit: true,
        ui: (store) => <InstallStatusPanel store={store} layout={layout} />,
      });
      const { screen } = world;
      const laptop = screen.getByRole("checkbox", { name: "Auto-install Laptop", exact: true });
      const visibleLabel = () => laptop.element().closest("label")?.textContent?.trim();
      const warning = "Installing restarts Jones Code and can interrupt active work.";
      await expect.element(laptop).toBeVisible();
      expect(visibleLabel()).toBe("Auto-install");
      expect(screen.container.textContent).not.toContain(warning);
      await laptop.click();
      await expect.element(laptop).toBeChecked();
      expect(screen.container.textContent).not.toContain(warning);
      expect(screen.container.textContent).not.toContain("Laptop may make a full backup copy");
      await click(screen, "Laptop update details");
      await expect
        .element(screen.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" }))
        .toBeVisible();
      await expect.element(laptop).toBeChecked();
      expect(visibleLabel()).toBe("Auto-install on Laptop when downloaded");
      expect(screen.container.textContent).not.toContain(warning);
      expect(screen.container.textContent).not.toContain("Laptop may make a full backup copy");
    },
  );

  it.each(["sidebar", "page"] as const)(
    "keeps a waiting device's All row short and its details complete (%s)",
    async (layout) => {
      await using world = await setup({
        laptopOptions: true,
        ui: (store) => <InstallStatusPanel store={store} layout={layout} />,
      });
      const { screen, fixture } = world;
      const miniAuto = screen.getByRole("checkbox", { name: "Auto-install Mini", exact: true });
      const visibleLabel = () => miniAuto.element().closest("label")?.textContent?.trim();
      await click(screen, layout === "page" ? "Edit devices" : "Edit");
      await screen.getByRole("checkbox", { name: "Include Mini", exact: true }).click();
      await click(screen, "Done");
      await poll(() => fixture.store.get().previewSelection.map((entry) => entry.label)).toEqual([
        "Mini",
      ]);
      await expect.element(miniAuto).toBeVisible();
      expect(visibleLabel()).toBe("Auto-install");
      // The checkbox sits outside the row button, so toggling it stays on All.
      await miniAuto.click();
      await expect.element(miniAuto).toBeChecked();
      await poll(() => fixture.store.get().previewSelection[0]?.autoInstall).toBe(true);
      expect(screen.container.querySelector("[data-device-detail]")).toBeNull();

      await click(screen, "Download on Laptop");
      await poll(() => fixture.snapshot().current).not.toBeNull();
      await poll(() => rowStatus(screen, "Mini")).toBe("Waiting on Laptop");
      const miniRow = () => screen.container.querySelector('[data-device-card="Mini"]');
      expect(miniRow()?.textContent).not.toContain("Starts after Laptop updates");
      expect(rowText(screen, "Mini")).toBeUndefined();
      await expect.element(miniAuto).toBeChecked();
      expect(visibleLabel()).toBe("Auto-install");

      await click(screen, "Mini update details");
      await poll(() =>
        screen.container.querySelector('[data-device-card="Mini"][data-device-detail]'),
      ).not.toBeNull();
      expect(rowStatus(screen, "Mini")).toBe("Waiting on Laptop");
      expect(rowText(screen, "Mini")).toBe("Starts after Laptop updates");
      await expect.element(miniAuto).toBeChecked();
      expect(visibleLabel()).toBe("Auto-install when downloaded");
    },
  );

  it("opts in per machine, keeps migration independent and downloads the reviewed selection", async () => {
    await using world = await setup({ laptopOptions: true });
    const { screen, fixture, calls } = world;
    const checkbox = (name: string) => screen.getByRole("checkbox", { name, exact: true });
    const all = checkbox("Auto-install all when downloaded");
    const laptop = checkbox("Auto-install Laptop");
    const migration = checkbox("Allow 30 minutes for Laptop migration");
    const badges = () =>
      [...screen.container.querySelectorAll("[data-auto-install-badge]")].map((badge) =>
        badge.closest("[data-device-card]")?.getAttribute("data-device-card"),
      );
    await expect.element(laptop).not.toBeChecked();
    await expect.element(migration).not.toBeInTheDocument();
    expect(badges()).toEqual([]);
    expect(screen.container.textContent).not.toContain(
      "restarts Jones Code and can interrupt active work",
    );
    await click(screen, "Edit");
    await checkbox("Include VPS").click();
    await checkbox("Include Mini").click();
    await checkbox("Auto-install all included devices").click();
    await click(screen, "Cancel");
    expect(fixture.store.get().previewSelection).toEqual([]);
    await expect.element(laptop).not.toBeChecked();
    await click(screen, "Edit");
    await checkbox("Include VPS").click();
    await checkbox("Include Mini").click();
    await click(screen, "Done");
    await click(screen, "Laptop");
    await migration.click();
    await click(screen, "All devices");
    await all.click();
    await expect.element(laptop).toBeChecked();
    await expect.element(checkbox("Auto-install Mini")).toBeChecked();
    await poll(badges).toEqual(["Laptop", "VPS", "Mini"]);
    await all.click();
    await expect.element(laptop).not.toBeChecked();
    await poll(badges).toEqual([]);
    await checkbox("Auto-install VPS").click();
    await laptop.click();
    await expect.element(all).toHaveAttribute("data-indeterminate");
    await poll(badges).toEqual(["Laptop", "VPS"]);
    await click(screen, "Laptop");
    await expect.element(migration).toBeChecked();
    await click(screen, "All devices");
    await click(screen, "Download on Laptop");
    await poll(
      () =>
        calls.find(
          (call) =>
            call.action === "fixture-installPlan" &&
            (call.input as { type: string }).type === "start",
        )?.input,
    ).toMatchObject({
      target: { laptopArtifactId: 9001, version: "0.1.0-fixture.2" },
      laptop: { action: "download", autoInstall: true, extendedMigration: true },
      select: expect.arrayContaining([
        expect.objectContaining({ label: "VPS", autoInstall: true }),
        expect.objectContaining({ label: "Mini" }),
      ]),
    });
    expect(
      fixture.snapshot().current?.devices.find((device) => device.label === "Mini")?.autoInstall,
    ).not.toBe(true);
  });

  it("toggles auto-install from a device's details while editing on the full page", async () => {
    await using world = await setup({
      laptopOptions: true,
      route: INSTALL_STATUS_PATH,
      ui: (store) => <InstallStatusPage store={store} />,
    });
    const { screen, fixture } = world;
    const vpsAuto = screen.getByRole("checkbox", { name: "Auto-install VPS", exact: true });
    await click(screen, "Edit devices");
    await screen.getByRole("checkbox", { name: "Include VPS", exact: true }).click();
    await click(screen, "Done");
    await poll(() => fixture.store.get().previewSelection.map((entry) => entry.label)).toEqual([
      "VPS",
    ]);
    await click(screen, "VPS");
    await click(screen, "Edit devices");
    await expect.element(vpsAuto).not.toBeChecked();
    await vpsAuto.click();
    await expect.element(vpsAuto).toBeChecked();
    await poll(() =>
      screen.container.querySelector("[data-device-detail] [data-auto-install-badge]"),
    ).not.toBeNull();
    // Editing holds the choice until Done saves it with the membership.
    expect(fixture.store.get().previewSelection[0]?.autoInstall).toBeUndefined();
    await click(screen, "Back to all devices");
    await click(screen, "Done");
    await poll(() => fixture.store.get().previewSelection[0]?.autoInstall).toBe(true);
  });

  it.each(["Auto-install all when downloaded", "Auto-install Laptop"])(
    "allows %s to revoke Laptop during the recovery check",
    async (control) => {
      await using world = await setup({ laptopOptions: true });
      const { screen, fixture, calls } = world;
      await click(screen, "Edit");
      await screen.getByRole("checkbox", { name: "Include VPS" }).click();
      await click(screen, "Done");
      await screen.getByRole("checkbox", { name: "Auto-install all when downloaded" }).click();
      await click(screen, "Download on Laptop");
      await poll(() => fixture.snapshot().current?.laptop.autoInstall).toBe(true);
      await world.stageLaptop();
      const checkbox = screen.getByRole("checkbox", { name: control, exact: true });
      await expect.element(checkbox).toBeChecked();
      await checkbox.click();
      await poll(() => fixture.snapshot().current?.laptop.autoInstall).toBe(false);
      expect(fixture.snapshot().current?.devices[0]?.autoInstall === true).toBe(
        control === "Auto-install Laptop",
      );
      await expect.element(button(screen, "Install on Laptop")).toBeInTheDocument();
      expect(calls.some((call) => call.action === "fixture-laptop-install")).toBe(false);
    },
  );

  it("recovers only the selected automatic installs after a verified Laptop restart", async () => {
    await using world = await setup({ laptopOptions: true });
    const { screen, fixture, calls } = world;
    await click(screen, "Edit");
    for (const name of ["Include VPS", "Include Mini", "Auto-install VPS", "Auto-install Laptop"])
      await screen.getByRole("checkbox", { name, exact: true }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await poll(() => fixture.snapshot().current?.laptop.autoInstall).toBe(true);
    await world.stageLaptop();
    await act(async () => {
      await fixture.beginAutomaticLaptopInstall();
      world.controller.close();
    });

    // The replacement controller has no renderer state or preview choices.
    const fresh = createInstallStatusStore();
    const restarted = startInstallPlanController(world.services, fresh);
    try {
      await poll(() => fresh.get().native?.current?.laptop.operations.at(-1)?.step).toBe("install");
      expect(fresh.get().native?.current?.laptop.gate).toBeUndefined();
      expect(calls.some((c) => c.action === "fixture-host-operationStart")).toBe(false);
      await world.commitLaptop();
      await poll(
        () =>
          fixture
            .snapshot()
            .current?.devices.filter((d) => d.operations.at(-1)?.receipt?.phase === "running")
            .length,
      ).toBe(2);
      await act(() => fixture.settleHost("Mini", "staged"));
      await act(() => fixture.settleHost("VPS", "staged"));
      const steps = (label: string) =>
        fixture
          .snapshot()
          .current?.devices.find((d) => d.label === label)
          ?.operations.map((op) => op.step);
      await poll(() => steps("VPS")).toEqual(["download", "install"]);
      expect(steps("Mini")).toEqual(["download"]);
      expect(calls.filter((c) => c.action === "fixture-laptop-install")).toHaveLength(1);
      expect(calls.some((c) => c.action === "fixture-review")).toBe(false);
    } finally {
      restarted.close();
    }
  });

  it.each([false, true])(
    "drops consent for a replacement artifact and keeps a staged Laptop install manual (seconds %s)",
    async (numeric) => {
      await using world = await setup({ laptopOptions: true, migrationLimit: numeric });
      const { screen, fixture, calls } = world;
      await click(screen, "Laptop");
      const laptop = screen.getByRole("checkbox", { name: "Auto-install Laptop" });
      const migration = screen.getByRole("checkbox", {
        name: "Allow 30 minutes for Laptop migration",
      });
      const seconds = screen.getByRole("spinbutton", { name: "Laptop migration limit (seconds)" });
      const changeLimit = () => (numeric ? seconds.fill("1247") : migration.click());
      await laptop.click();
      await changeLimit();
      await expect.element(laptop).toBeChecked();
      if (numeric) await expect.element(seconds).toHaveValue(1247);
      else await expect.element(migration).toBeChecked();
      const desktop = world.desktop();
      await world.publish({
        ...desktop,
        jones: {
          ...desktop.jones!,
          provenance: { ...desktop.jones!.provenance!, artifactId: 9002 },
        },
      });
      await click(screen, "Laptop");
      await expect.element(laptop).not.toBeChecked();
      if (numeric) await expect.element(seconds).toHaveValue(900);
      else await expect.element(migration).not.toBeChecked();
      await world.stageLaptop();
      await click(screen, "Laptop");
      await expect.element(laptop).not.toBeInTheDocument();
      expect(screen.container.textContent).toContain("Install it manually on Laptop");
      await changeLimit();
      expect(fixture.snapshot().current).toBeNull();
      await click(screen, "Install on Laptop");
      await confirmInline(screen);
      await poll(
        () =>
          calls.find(
            (call) =>
              call.action === "fixture-installPlan" &&
              (call.input as { type: string }).type === "start",
          )?.input,
      ).toMatchObject({
        target: { laptopArtifactId: 9002 },
        laptop: {
          action: "install",
          ...(numeric ? { migrationSeconds: 1247 } : { extendedMigration: true }),
        },
      });
      expect(calls.some((call) => call.action === "fixture-laptop-download")).toBe(false);
    },
  );

  it("edits a running Laptop download and explains a manual hold once staged", async () => {
    await using world = await setup({ laptopOptions: true });
    const { screen, fixture, calls } = world;
    await click(screen, "Download on Laptop");
    await poll(() => fixture.snapshot().current?.laptop.operations.at(-1)?.result?.status).toBe(
      "running",
    );
    await click(screen, "Laptop");
    await screen.getByRole("checkbox", { name: "Auto-install Laptop" }).click();
    await poll(
      () =>
        calls.find(
          (call) =>
            call.action === "fixture-installPlan" &&
            (call.input as { type: string }).type === "edit",
        )?.input,
    ).toMatchObject({
      laptop: { autoInstall: true },
      select: [],
      deselect: [],
    });
    await world.stageLaptop();
    const native = fixture.store.get().native!;
    const plan = native.current!;
    await act(() =>
      fixture.store.update({
        native: {
          ...native,
          current: {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              autoInstallHold: "Automatic install paused. Install manually.",
            },
          },
        },
      }),
    );
    expect(screen.container.textContent).toContain("Automatic install paused. Install manually.");
    expect(screen.container.querySelector('[aria-label="Auto-install Laptop"]')).toBeNull();
    expect(calls.some((call) => call.action === "fixture-laptop-install")).toBe(false);
  });

  it.each([
    {
      message: "The staged app is missing.",
      planOwnsStage: true,
      advice: "Abandon the staged update in Laptop details.",
    },
    {
      message: "The staged app could not be read.",
      planOwnsStage: false,
      advice: "Copy status from Laptop details for troubleshooting.",
    },
  ])("shows the native Laptop block and an available next step ($message)", async (scenario) => {
    await using world = await setup({ laptopOptions: true });
    const { screen, fixture } = world;
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await poll(() => rowStatus(screen, "Laptop")).toBe("Downloaded");

    const desktop = world.desktop();
    const jones = desktop.jones!;
    await world.publish({
      ...desktop,
      message: scenario.message,
      jones: {
        ...jones,
        phase: "blocked",
        capability: { ...jones.capability, install: false, reason: "blocked" },
        message: scenario.message,
      },
    });
    const native = fixture.store.get().native!;
    const plan = native.current!;
    const download = plan.laptop.operations.at(-1)!;
    const genericHold = "Automatic install paused. Review the Laptop and install manually.";
    await act(() =>
      fixture.store.update({
        native: {
          ...native,
          view: { ...native.view, deviceRecovery: 1 },
          current: {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              autoInstallHold: genericHold,
              operations: [
                {
                  ...download,
                  ...(scenario.planOwnsStage ? { createdStagedHandle: jones.stagedHandle! } : {}),
                },
              ],
            },
          },
        },
      }),
    );

    const detail = `${scenario.message} ${scenario.advice}`;
    expect(rowStatus(screen, "Laptop")).toBe("Blocked");
    expect(rowText(screen, "Laptop")).toBe(detail);
    expect(screen.container.textContent).not.toContain(genericHold);
    await expect.element(button(screen, "Install on Laptop")).not.toBeInTheDocument();
    await expect.element(button(screen, "Download on Laptop")).not.toBeInTheDocument();

    await click(screen, "Laptop update details");
    expect(rowText(screen, "Laptop")).toBe(detail);
    if (scenario.planOwnsStage) {
      await expect.element(button(screen, "Abandon staged update")).toBeEnabled();
    } else {
      await expect.element(button(screen, "Abandon staged update")).not.toBeInTheDocument();
      expect(await copyDiagnostic(screen, "labeled")).toContain(scenario.message);
    }
  });

  it("confirms or cancels device installs inline inside the panel without calling external dialogs", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");
    await act(() => fixture.settleHost("VPS", "staged"));
    await click(screen, "VPS update details");

    // Clicking Install shows an inline confirmation inside the VPS detail card; Cancel sends nothing.
    await click(screen, "Install on VPS");
    const prompt = await confirmInline(screen, false);
    expect(prompt).toContain("Install source");
    expect(prompt).toContain("VPS");
    expect(
      calls.filter(
        (c) =>
          c.action === "fixture-host-operationStart" &&
          (c.input as { input: { action: { kind: string } } }).input.action.kind === "install",
      ),
    ).toHaveLength(0);

    // Escape cancels the inline confirmation without leaving the VPS detail card.
    await click(screen, "Install on VPS");
    await poll(() => screen.container.querySelector("[data-inline-confirm]")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await poll(() => screen.container.querySelector("[data-inline-confirm]")).toBeNull();
    expect(
      screen.container.querySelector('[data-device-card="VPS"][data-device-detail]'),
    ).not.toBeNull();

    // Confirming inline dispatches the install without invoking the external confirm service.
    await click(screen, "Install on VPS");
    await confirmInline(screen, true);
    await poll(() => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.step).toBe(
      "install",
    );
    expect(calls.filter((c) => c.action === "fixture-review")).toHaveLength(0);
  });

  describe("while another device reports progress", () => {
    /** Laptop runs the update, VPS has downloaded it and Mini is still downloading. */
    async function setupRollout() {
      const world = await setup();
      const { screen, fixture } = world;
      await click(screen, "Edit");
      await screen.getByRole("checkbox", { name: "Include VPS" }).click();
      await screen.getByRole("checkbox", { name: "Include Mini" }).click();
      await click(screen, "Done");
      await click(screen, "Download on Laptop");
      await world.stageLaptop();
      await click(screen, "Install on Laptop");
      await confirmInline(screen);
      await world.commitLaptop();
      const device = (label: string) =>
        fixture.snapshot().current?.devices.find((d) => d.label === label);
      await poll(() =>
        ["VPS", "Mini"].map((label) => device(label)?.operations.at(-1)?.receipt?.phase),
      ).toEqual(["running", "running"]);
      await act(() => fixture.settleHost("VPS", "staged"));
      return Object.assign(world, { device });
    }

    it("installs the build that was reviewed", async () => {
      await using world = await setupRollout();
      const { screen, fixture, device } = world;
      await click(screen, "VPS update details");
      await click(screen, "Install on VPS");
      await poll(() => screen.container.querySelector("[data-inline-confirm]")).not.toBeNull();
      await act(() => fixture.settleHost("Mini", "staged"));
      await confirmInline(screen);
      await poll(() => device("VPS")?.operations.at(-1)?.step).toBe("install");
      expect(fixture.store.get().error).toBeNull();
    });

    it("stops scheduling the plan", async () => {
      await using world = await setupRollout();
      const { screen, fixture } = world;
      await click(screen, "Stop scheduling this plan");
      await poll(() => screen.container.querySelector("[data-inline-confirm]")).not.toBeNull();
      await act(() => fixture.settleHost("Mini", "staged"));
      await confirmInline(screen);
      await poll(() => fixture.snapshot().last?.cancelled).toBe(true);
      expect(fixture.store.get().error).toBeNull();
    });

    it("saves an edit that was begun before", async () => {
      await using world = await setupRollout();
      const { screen, fixture, device } = world;
      await click(screen, "Edit");
      await act(() => fixture.settleHost("Mini", "staged"));
      await screen.getByRole("checkbox", { name: "Auto-install VPS" }).click();
      await click(screen, "Done");
      await poll(() => device("VPS")?.autoInstall).toBe(true);
      expect(fixture.store.get().error).toBeNull();
    });

    it("still refuses an install once the device was taken out elsewhere", async () => {
      await using world = await setupRollout();
      const { screen, fixture, calls } = world;
      await click(screen, "VPS update details");
      await click(screen, "Install on VPS");
      await poll(() => screen.container.querySelector("[data-inline-confirm]")).not.toBeNull();
      const { planId, revision, devices } = fixture.snapshot().current!;
      const { environmentId } = devices.find((d) => d.label === "VPS")!;
      await act(async () => {
        await world.bridge.installPlan({
          type: "end",
          planId,
          environmentId,
          expectedRevision: revision,
        });
      });
      await confirmInline(screen);
      await poll(() => fixture.store.get().error).toContain("changed");
      expect(
        calls.filter(
          (c) =>
            c.action === "fixture-host-operationStart" &&
            (c.input as { input: { action: { kind: string } } }).input.action.kind === "install",
        ),
      ).toHaveLength(0);
    });
  });

  it("auto-installs all already-downloaded devices from the overview checkbox without confirmations", async () => {
    await using world = await setup();
    const { screen, fixture, calls } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(() =>
      fixture
        .snapshot()
        .current?.devices.every((d) => d.operations.at(-1)?.receipt?.phase === "running"),
    ).toBe(true);
    await act(() => fixture.settleHost("VPS", "staged"));
    await act(() => fixture.settleHost("Mini", "staged"));

    // Checking the overview Auto-install checkbox immediately installs both downloaded devices.
    await screen.getByRole("checkbox", { name: "Auto-install all when downloaded" }).click();
    await poll(() =>
      fixture.snapshot().current?.devices.every((d) => d.operations.at(-1)?.step === "install"),
    ).toBe(true);
    expect(screen.container.querySelector("[data-inline-confirm]")).toBeNull();
    expect(calls.filter((c) => c.action === "fixture-review")).toHaveLength(0);
  });

  it("lets the user toggle per-device auto-install in Edit mode even after downloads are locked/staged", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await screen.getByRole("checkbox", { name: "Include Mini" }).click();
    await click(screen, "Done");
    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(() =>
      fixture
        .snapshot()
        .current?.devices.every((d) => d.operations.at(-1)?.receipt?.phase === "running"),
    ).toBe(true);
    await act(() => fixture.settleHost("VPS", "staged"));
    await act(() => fixture.settleHost("Mini", "staged"));

    // Open Edit while both devices are staged (Include checkboxes are locked, Auto-install checkboxes are enabled).
    await click(screen, "Edit");
    await expect
      .element(screen.getByRole("checkbox", { name: "Include VPS" }))
      .toHaveAttribute("aria-disabled", "true");
    await screen.getByRole("checkbox", { name: "Auto-install VPS" }).click();
    await click(screen, "Done");

    // VPS auto-installs immediately; Mini remains downloaded waiting for manual command.
    await poll(
      () =>
        fixture
          .snapshot()
          .current?.devices.find((d) => d.label === "VPS")
          ?.operations.at(-1)?.step,
    ).toBe("install");
    expect(
      fixture
        .snapshot()
        .current?.devices.find((d) => d.label === "Mini")
        ?.operations.at(-1)?.step,
    ).toBe("download");

    // Toggling Auto-install directly inside Mini's detail card installs Mini too.
    await click(screen, "Mini update details");
    await screen.getByRole("checkbox", { name: "Auto-install Mini" }).click();
    await poll(
      () =>
        fixture
          .snapshot()
          .current?.devices.find((d) => d.label === "Mini")
          ?.operations.at(-1)?.step,
    ).toBe("install");
  });

  it("carries auto-install selections configured in Preview through Laptop update and auto-installs once downloaded", async () => {
    await using world = await setup();
    const { screen, fixture } = world;
    await click(screen, "Edit");
    await screen.getByRole("checkbox", { name: "Include VPS" }).click();
    await screen.getByRole("checkbox", { name: "Auto-install VPS" }).click();
    await click(screen, "Done");
    expect(fixture.store.get().previewSelection[0]?.autoInstall).toBe(true);

    await click(screen, "Download on Laptop");
    await world.stageLaptop();
    await click(screen, "Install on Laptop");
    await confirmInline(screen);
    await world.commitLaptop();
    await poll(
      () => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.receipt?.phase,
    ).toBe("running");

    // Once the download finishes, VPS automatically installs without any extra click.
    await act(() => fixture.settleHost("VPS", "staged"));
    await poll(() => fixture.snapshot().current?.devices[0]?.operations.at(-1)?.step).toBe(
      "install",
    );
  });
});
