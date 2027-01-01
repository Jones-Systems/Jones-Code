import "../../index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  describeJarvisDeliveryReason,
  type DesktopJarvisStatusBridge,
  type JarvisControlRequest,
  type JarvisControlResult,
  type JarvisDispatcherTarget,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { RunningAgentsPillAppearanceControls } from "../sidebarAppearance/RunningAgentsPillAppearanceControls";
import {
  THREAD_BOARD_APPEARANCE_KEY,
  type ResolvedRunningAgentsPillAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useThreadBoardAppearanceControls } from "../sidebarAppearance/useThreadBoardAppearance";
import { useDesktopJarvisStatus } from "./jarvisStatus";
import { summarizeRunningAgents, type MachineRunningAgentsInput } from "./model";
import { RunningAgentsPill } from "./RunningAgentsPill";

function useBoardAppearanceReset() {
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    },
  };
}

function machine(
  label: string,
  counts: MachineRunningAgentsInput["counts"],
  enabled = true,
): MachineRunningAgentsInput {
  return {
    environmentId: EnvironmentId.make(label.toLowerCase().replaceAll(" ", "-")),
    label,
    machineKind: null,
    enabled,
    counts,
  };
}

async function renderPill(
  machines: ReadonlyArray<MachineRunningAgentsInput>,
  options?: {
    jarvisStatus?: JarvisStatusSnapshot | null;
    appearance?: ResolvedRunningAgentsPillAppearance;
    onOpenDispatcher?: (target: JarvisDispatcherTarget) => void;
  },
) {
  const container = document.createElement("div");
  const summary = summarizeRunningAgents(machines);
  const fixture = (jarvisStatus: JarvisStatusSnapshot | null) => (
    <RunningAgentsPill
      summary={summary}
      jarvisStatus={jarvisStatus}
      appearance={options?.appearance}
      onOpenDispatcher={options?.onOpenDispatcher}
    />
  );
  const screen = await render(fixture(options?.jarvisStatus ?? null), { container, router: false });
  await expect.poll(() => container.querySelector("[data-running-agents]")).not.toBeNull();
  return {
    screen,
    pill: container.querySelector<HTMLElement>("[data-running-agents]")!,
    setStatus: (status: JarvisStatusSnapshot) => screen.rerender(fixture(status)),
  };
}

const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
const rows = () =>
  [...(popup()?.querySelectorAll("li") ?? [])].map((row) => [
    row.querySelector(":scope > span:nth-last-child(2)")?.textContent,
    row.querySelector(":scope > span:last-child")?.textContent,
  ]);

it("shows a leading tilde when a machine is disconnected and per-machine breakdown on hover", async () => {
  const { screen, pill } = await renderPill([
    machine("Studio Laptop", { agents: 2, subagents: 3, needsInput: 1, queued: 0 }),
    machine("Build Server", { agents: 1, subagents: 0, needsInput: 0, queued: 2 }),
    machine("Spare Desktop", { agents: 0, subagents: 0, needsInput: 0, queued: 0 }),
    machine("Office Box", null),
    machine("Retired Box", null, false),
  ]);
  await using _screen = screen;

  expect(pill.textContent).toBe("~6");
  expect(pill.dataset.jarvisState).toBe("off");
  expect(pill.dataset.runningAgentsDefaultStyle).toBe("d3");
  expect(pill.style.getPropertyValue("--running-agents-dark-backing")).toBe("0.15");
  expect(pill.getAttribute("aria-label")).toBe(
    "6 agents running. 1 machine is not connected, so its agents are not counted.",
  );
  const expected = [
    ["Studio Laptop", "2 agents · 3 subagents · 1 needs you"],
    ["Build Server", "1 agent · 2 queued"],
    ["Spare Desktop", "Idle"],
    ["Office Box", "Not connected"],
    ["Retired Box", "Connection disabled"],
  ];

  await userEvent.hover(pill);
  await expect.poll(rows).toEqual(expected);
  expect(popup()?.textContent).toContain("6 agents running");
  expect(popup()?.querySelector("[data-jarvis-tooltip-status]")).toBeNull();
  await userEvent.unhover(pill);
  await expect.poll(() => popup()).toBeNull();

  await act(async () => pill.focus());
  await expect.poll(rows).toEqual(expected);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => popup()).toBeNull();
});

it("shows an unknown count instead of zero when no machine is live", async () => {
  const { screen, pill } = await renderPill([machine("Office Box", null)]);
  await using _screen = screen;

  expect(pill.textContent).toBe("–");
  expect(pill.dataset.runningAgents).toBe("unknown");
  expect(pill.getAttribute("aria-label")).toBe(
    "Running agents unavailable: no machine is connected",
  );
});

it("switches to Jarvis ready and recording states including C vs D appearance modes", async () => {
  const readyRender = await renderPill(
    [machine("Studio Laptop", { agents: 0, subagents: 0, needsInput: 0, queued: 0 })],
    { jarvisStatus: { availability: "connected", captureState: "ready" } },
  );
  await using _ready = readyRender.screen;

  expect(readyRender.pill.dataset.jarvisState).toBe("ready");
  expect(readyRender.pill.textContent).toBe("0");
  expect(readyRender.pill.getAttribute("aria-label")).toContain("Jarvis: Ready");
  await userEvent.hover(readyRender.pill);
  await expect
    .poll(() => popup()?.querySelector("[data-jarvis-tooltip-status]")?.textContent)
    .toBe("Jarvis: Ready");
  await userEvent.unhover(readyRender.pill);
  await expect.poll(() => popup()).toBeNull();

  const recSolid = await renderPill(
    [machine("Studio Laptop", { agents: 2, subagents: 0, needsInput: 0, queued: 0 })],
    {
      jarvisStatus: { availability: "connected", captureState: "recording" },
      appearance: { defaultStyle: "d3", darkBacking: 15, recordingStyle: "solid-red" },
    },
  );
  await using _recSolid = recSolid.screen;
  expect(recSolid.pill.dataset.jarvisState).toBe("recording");
  expect(recSolid.pill.dataset.jarvisRecordingStyle).toBe("solid-red");
  expect(recSolid.pill.querySelector("[data-jarvis-rec-dot]")).toBeNull();
  expect(recSolid.pill.querySelector(".lucide-bot")).not.toBeNull();

  const recMic = await renderPill(
    [machine("Studio Laptop", { agents: 2, subagents: 0, needsInput: 0, queued: 0 })],
    {
      jarvisStatus: { availability: "connected", captureState: "recording" },
      appearance: { defaultStyle: "d3", darkBacking: 15, recordingStyle: "mic-morph" },
    },
  );
  await using _recMic = recMic.screen;
  expect(recMic.pill.dataset.jarvisState).toBe("recording");
  expect(recMic.pill.dataset.jarvisRecordingStyle).toBe("mic-morph");
  expect(recMic.pill.querySelector("[data-jarvis-rec-dot]")).not.toBeNull();
  expect(recMic.pill.querySelector(".lucide-mic")).not.toBeNull();
  expect(recMic.pill.querySelector(".lucide-bot")).toBeNull();
});

it("keeps the hover card open for Dismiss and displays the next failed capture", async () => {
  const held = {
    availability: "connected",
    captureState: "ready",
    lastDelivery: { captureId: "held-capture", code: "transcript_held", retryAllowed: false },
  } satisfies JarvisStatusSnapshot;
  const failed = {
    ...held,
    lastDelivery: { captureId: "failed-capture", code: "queue_full", retryAllowed: false },
  } satisfies JarvisStatusSnapshot;
  const { screen, pill, setStatus } = await renderPill([machine("Office Box", null)], {
    jarvisStatus: held,
  });
  await using _screen = screen;

  expect(pill.dataset.jarvisDeliveryAlert).toBe("amber");
  expect(pill.dataset.jarvisState).toBe("ready");
  expect(pill.querySelector(".lucide-bot")).not.toBeNull();
  const heldRing = pill.querySelector<HTMLElement>('[data-jarvis-delivery-indicator="amber"]')!;
  expect(getComputedStyle(heldRing).borderTopStyle).toBe("solid");
  expect(getComputedStyle(heldRing).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  await userEvent.hover(pill);
  await expect.poll(() => popup()?.textContent).toContain("Last delivery held");
  {
    using _timers = fakeTimers();
    await userEvent.hover(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => vi.advanceTimersByTimeAsync(250));
  }
  expect(popup()?.textContent).toContain("Wake word missing");

  await screen.getByRole("button", { name: "Dismiss" }).click();
  await expect.poll(() => pill.dataset.jarvisDeliveryAlert).toBeUndefined();
  expect(popup()?.textContent).not.toContain("Last delivery held");
  await setStatus({ ...held, lastDelivery: { ...held.lastDelivery, code: "turn_held" } });
  expect(pill.dataset.jarvisDeliveryAlert).toBeUndefined();

  await setStatus(failed);
  expect(pill.dataset.jarvisDeliveryAlert).toBe("red");
  expect(pill.querySelector(".lucide-bot")).not.toBeNull();
  const failedDot = pill.querySelector<HTMLElement>('[data-jarvis-delivery-indicator="red"]')!;
  expect(getComputedStyle(failedDot).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  await expect.poll(() => popup()?.textContent).toContain("Last delivery failed");
  expect(popup()?.textContent).toContain("Capture queue full");

  await setStatus({ ...failed, captureState: "recording" });
  expect(pill.dataset.jarvisDeliveryAlert).toBeUndefined();
  expect(pill.querySelector("[data-jarvis-delivery-indicator]")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => popup()).toBeNull();
});

const dispatcherTarget = {
  environmentId: EnvironmentId.make("office-box"),
  threadId: ThreadId.make("dispatcher-thread-1"),
} satisfies JarvisDispatcherTarget;

let nextDeliveryNumber = 0;

// Each status names a fresh capture, since a dismissal persists for its capture ID.
function heldDelivery(
  code: NonNullable<JarvisStatusSnapshot["lastDelivery"]>["code"],
  target?: JarvisDispatcherTarget,
): JarvisStatusSnapshot {
  return {
    availability: "connected",
    captureState: "ready",
    lastDelivery: {
      captureId: `capture-${code}-${++nextDeliveryNumber}`,
      code,
      retryAllowed: false,
      ...(target ? { dispatcherTarget: target } : {}),
    },
  };
}

const openDispatcherButton = () =>
  popup()?.querySelector<HTMLButtonElement>("[data-jarvis-open-dispatcher]") ?? null;
const dispatcherNote = () =>
  popup()?.querySelector<HTMLElement>("[data-jarvis-dispatcher-unavailable]") ?? null;

it("opens the original Dispatcher beside Dismiss without dismissing the alert", async () => {
  const onOpenDispatcher = vi.fn<(target: JarvisDispatcherTarget) => void>();
  const { screen, pill } = await renderPill([machine("Office Box", null)], {
    jarvisStatus: heldDelivery("dispatch_outcome_unknown", dispatcherTarget),
    onOpenDispatcher,
  });
  await using _screen = screen;

  expect(pill.dataset.jarvisDeliveryAlert).toBe("amber");
  await userEvent.hover(pill);
  await expect.poll(() => popup()?.textContent).toContain("Dispatcher outcome unknown");
  const open = screen.getByRole("button", { name: "Open Dispatcher" });
  const dismiss = screen.getByRole("button", { name: "Dismiss" });
  await expect.element(open).toBeVisible();
  await expect.element(dismiss).toBeVisible();
  expect(openDispatcherButton()?.getAttribute("aria-disabled")).toBeNull();
  expect(dispatcherNote()).toBeNull();
  // Beside Dismiss in one action row, Open Dispatcher first.
  const openBox = openDispatcherButton()!.getBoundingClientRect();
  const dismissBox = dismiss.element().getBoundingClientRect();
  expect(openDispatcherButton()!.parentElement).toBe(dismiss.element().parentElement);
  expect(Math.abs(openBox.top - dismissBox.top)).toBeLessThan(2);
  expect(openBox.right).toBeLessThanOrEqual(dismissBox.left);

  // Moving onto the button keeps the sticky card open.
  {
    using _timers = fakeTimers();
    await userEvent.hover(open);
    await act(async () => vi.advanceTimersByTimeAsync(250));
  }
  expect(openDispatcherButton()).not.toBeNull();

  await open.click();
  expect(onOpenDispatcher).toHaveBeenCalledExactlyOnceWith(dispatcherTarget);
  await expect.poll(() => popup()).toBeNull();
  // Navigation only: the alert, its indicator and its card remain until dismissed.
  expect(pill.dataset.jarvisDeliveryAlert).toBe("amber");
  await act(async () => pill.focus());
  await expect.poll(() => popup()?.textContent).toContain("Last delivery held");
  expect(openDispatcherButton()).not.toBeNull();

  await userEvent.tab();
  await expect.element(open).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onOpenDispatcher).toHaveBeenCalledTimes(2);
  expect(onOpenDispatcher).toHaveBeenLastCalledWith(dispatcherTarget);
  expect(pill.dataset.jarvisDeliveryAlert).toBe("amber");
});

it("disables Open Dispatcher honestly when the original target is missing or unknown", async () => {
  const onOpenDispatcher = vi.fn<(target: JarvisDispatcherTarget) => void>();
  const { screen, pill, setStatus } = await renderPill([machine("Office Box", null)], {
    jarvisStatus: heldDelivery("dispatch_rejected"),
    onOpenDispatcher,
  });
  await using _screen = screen;

  await act(async () => pill.focus());
  await expect.poll(() => popup()?.textContent).toContain("Last delivery failed");
  const open = screen.getByRole("button", { name: "Open Dispatcher" });
  await expect.element(open).toHaveAttribute("aria-disabled", "true");
  expect(dispatcherNote()?.textContent).toBe(
    "Original Dispatcher thread unavailable for this alert.",
  );
  expect(openDispatcherButton()?.getAttribute("aria-describedby")).toBe(dispatcherNote()?.id);
  // Still focusable so the reason is reachable from the keyboard, but inert.
  await userEvent.tab();
  await expect.element(open).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await act(async () => openDispatcherButton()!.click());
  expect(onOpenDispatcher).not.toHaveBeenCalled();
  expect(popup()).not.toBeNull();
  expect(pill.dataset.jarvisDeliveryAlert).toBe("red");

  // A recorded target on an environment this app has never saved is not guessed at either.
  await setStatus(
    heldDelivery("dispatch_outcome_unknown", {
      environmentId: EnvironmentId.make("removed-environment"),
      threadId: ThreadId.make("dispatcher-thread-1"),
    }),
  );
  await expect
    .poll(() => dispatcherNote()?.textContent)
    .toBe("Original Dispatcher is on an environment this app does not know.");
  await expect.element(open).toHaveAttribute("aria-disabled", "true");
  await act(async () => openDispatcherButton()!.click());
  expect(onOpenDispatcher).not.toHaveBeenCalled();

  // Dismiss stays available and independent.
  await screen.getByRole("button", { name: "Dismiss" }).click();
  await expect.poll(() => pill.dataset.jarvisDeliveryAlert).toBeUndefined();
});

it("offers Open Dispatcher only for alerts that reached the Dispatcher stage", async () => {
  const onOpenDispatcher = vi.fn<(target: JarvisDispatcherTarget) => void>();
  const { screen, pill, setStatus } = await renderPill([machine("Office Box", null)], {
    jarvisStatus: heldDelivery("transcript_held", dispatcherTarget),
    onOpenDispatcher,
  });
  await using _screen = screen;

  await act(async () => pill.focus());
  for (const code of [
    "transcript_held",
    "transcript_markers_held",
    "transcript_mode_held",
    "turn_held",
    "transcription_failed",
    "upload_unknown",
    "screenshot_stage_failed",
    "queue_full",
    "capture_expired",
    "lifecycle_failed",
  ] as const) {
    await setStatus(heldDelivery(code, dispatcherTarget));
    await expect.poll(() => popup()?.textContent).toContain(describeJarvisDeliveryReason(code));
    expect(openDispatcherButton(), code).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" }).element()).toBeVisible();
  }

  // Routing-stage alerts open a recorded target, and say nothing when none was chosen.
  for (const code of [
    "no_dispatcher_reachable",
    "broker_failed",
    "broker_unknown",
    "review_blocked",
  ] as const) {
    await setStatus(heldDelivery(code, dispatcherTarget));
    await expect
      .poll(() => openDispatcherButton()?.getAttribute("aria-disabled"), { message: code })
      .toBeNull();
    expect(openDispatcherButton(), code).not.toBeNull();
    await setStatus(heldDelivery(code));
    await expect.poll(() => openDispatcherButton(), { message: code }).toBeNull();
    expect(dispatcherNote(), code).toBeNull();
  }

  for (const code of [
    "dispatch_outcome_unknown",
    "dispatch_rejected",
    "dispatcher_needs_setup",
    "dispatcher_needs_reset",
    "dispatcher_needs_checkout",
  ] as const) {
    await setStatus(heldDelivery(code, dispatcherTarget));
    await expect
      .poll(() => openDispatcherButton()?.getAttribute("aria-disabled"), { message: code })
      .toBeNull();
    await setStatus(heldDelivery(code));
    await expect
      .poll(() => openDispatcherButton()?.getAttribute("aria-disabled"), { message: code })
      .toBe("true");
  }
  expect(onOpenDispatcher).not.toHaveBeenCalled();
});

it("shows no Open Dispatcher where no navigation is wired", async () => {
  const { screen, pill } = await renderPill([machine("Office Box", null)], {
    jarvisStatus: heldDelivery("dispatch_outcome_unknown", dispatcherTarget),
  });
  await using _screen = screen;
  await act(async () => pill.focus());
  await expect.poll(() => popup()?.textContent).toContain("Last delivery held");
  expect(openDispatcherButton()).toBeNull();
});

function installJarvisBridge(jarvisStatus: DesktopJarvisStatusBridge) {
  vi.stubGlobal("desktopBridge", { jarvisStatus });
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

function mockJarvisBridge(initialStatus: JarvisStatusSnapshot) {
  let onStatusChanged: ((status: JarvisStatusSnapshot) => void) | undefined;
  const control = vi.fn<NonNullable<DesktopJarvisStatusBridge["control"]>>();
  const bridge = {
    getStatus: async () => initialStatus,
    onStatusChanged: (listener) => {
      onStatusChanged = listener;
      return () => {
        onStatusChanged = undefined;
      };
    },
    control,
  } satisfies DesktopJarvisStatusBridge;
  return {
    ...installJarvisBridge(bridge),
    control,
    emit: (status: JarvisStatusSnapshot) => act(async () => onStatusChanged?.(status)),
  };
}

function LivePill() {
  return (
    <RunningAgentsPill
      summary={summarizeRunningAgents([machine("Office Box", null)])}
      jarvisStatus={useDesktopJarvisStatus()}
      enableJarvisControls
    />
  );
}

it("right-clicks to control live Jarvis and reads status changes from the bridge", async () => {
  const connected = { availability: "connected", captureState: "ready" } as const;
  const muted = { ...connected, captureState: "muted" } as const;
  const recording = {
    ...connected,
    captureState: "recording",
    activeCaptureId: "recording-id",
  } as const;
  const off = { ...connected, captureState: "off" } as const;
  const offline = { availability: "offline", captureState: null } as const;
  using bridge = mockJarvisBridge(connected);
  bridge.control
    .mockResolvedValueOnce({ ok: true, outcome: "applied", status: muted })
    .mockResolvedValueOnce({ ok: true, outcome: "applied", status: connected })
    .mockResolvedValueOnce({ ok: true, outcome: "applied", status: connected })
    .mockResolvedValueOnce({ ok: true, outcome: "applied", status: off })
    .mockResolvedValueOnce({ ok: true, outcome: "applied", status: connected });
  await using screen = await render(<LivePill />, { router: false });
  const pill = screen.container.querySelector<HTMLElement>("[data-running-agents]")!;
  await expect.poll(() => pill.dataset.jarvisState).toBe("ready");

  async function choose(label: string, request: JarvisControlRequest) {
    await userEvent.click(pill, { button: "right" });
    const item = screen.getByRole("menuitem", { name: label, exact: true });
    await expect.element(item).toBeVisible();
    await expect.poll(() => popup()).toBeNull();
    await item.click();
    expect(bridge.control).toHaveBeenLastCalledWith(request);
    await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
  }

  await userEvent.hover(pill);
  await expect.poll(() => popup()?.textContent).toContain("Right-click for Jarvis controls");
  await choose("Pause Jarvis", { action: "pause" });
  await expect.poll(() => pill.getAttribute("aria-label")).toContain("Jarvis: Muted");
  await choose("Resume Jarvis", { action: "resume" });
  await expect.poll(() => pill.dataset.jarvisState).toBe("ready");
  await bridge.emit(recording);
  await choose("Cancel Recording", { action: "cancel", captureId: recording.activeCaptureId });
  await choose("Turn Off Jarvis", { action: "off" });
  await expect.poll(() => pill.dataset.jarvisState).toBe("off");
  await bridge.emit(offline);
  await choose("Start Jarvis", { action: "start" });
  expect(bridge.control).toHaveBeenCalledTimes(5);
});

it("shows delivery-only updates from an older preload without enabling controls", async () => {
  const ready = { availability: "connected", captureState: "ready" } as const;
  let emit: ((status: JarvisStatusSnapshot) => void) | undefined;
  const jarvisStatus = {
    getStatus: async () => ready,
    onStatusChanged: (listener) => {
      emit = listener;
      return () => {
        emit = undefined;
      };
    },
  } satisfies DesktopJarvisStatusBridge;
  using _bridge = installJarvisBridge(jarvisStatus);
  await using screen = await render(<LivePill />, { router: false });
  const pill = screen.container.querySelector<HTMLElement>("[data-running-agents]")!;
  await expect.poll(() => pill.dataset.jarvisState).toBe("ready");
  await act(async () =>
    emit?.({
      ...ready,
      lastDelivery: { captureId: "new-delivery", code: "upload_unknown", retryAllowed: false },
    }),
  );
  expect(pill.dataset.jarvisDeliveryAlert).toBe("amber");
  await userEvent.hover(pill);
  await expect.poll(() => popup()?.textContent).toContain("Last delivery held");
  expect(popup()?.textContent).not.toContain("Right-click for Jarvis controls");
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  expect(pill.dispatchEvent(contextMenu)).toBe(true);
  await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
});

it("supports keyboard dismissal and disables menu actions while a command is pending", async () => {
  const ready = { availability: "connected", captureState: "ready" } as const;
  using bridge = mockJarvisBridge({
    ...ready,
    lastDelivery: { captureId: "keyboard-delivery", code: "queue_full", retryAllowed: false },
  });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof bridge.control>>>();
  bridge.control.mockReturnValueOnce(pending.promise);
  await using screen = await render(<LivePill />, { router: false });
  const pill = screen.container.querySelector<HTMLElement>("[data-running-agents]")!;
  await expect.poll(() => pill.dataset.jarvisDeliveryAlert).toBe("red");
  await act(async () => pill.focus());
  const dismiss = screen.getByRole("button", { name: "Dismiss" });
  await expect.element(dismiss).toBeVisible();
  await userEvent.tab();
  await expect.element(dismiss).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => pill.dataset.jarvisDeliveryAlert).toBeUndefined();

  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  const pause = screen.getByRole("menuitem", { name: "Pause Jarvis" });
  await pause.click();
  await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
  await userEvent.click(pill, { button: "right" });
  await expect.element(pause).toHaveAttribute("aria-disabled", "true");
  await expect
    .element(screen.getByRole("menuitem", { name: "Turn Off Jarvis" }))
    .toHaveAttribute("aria-disabled", "true");
  await act(async () => pending.resolve({ ok: true, outcome: "applied", status: ready }));
  await expect.element(pause).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
});

const menuLabels = () =>
  [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);

it("puts Missed Me first and shows it only when connected Jarvis reports it", async () => {
  const ready = { availability: "connected", captureState: "ready" } as const;
  using bridge = mockJarvisBridge(ready);
  await using screen = await render(<LivePill />, { router: false });
  const pill = screen.container.querySelector<HTMLElement>("[data-running-agents]")!;
  await expect.poll(() => pill.dataset.jarvisState).toBe("ready");
  await userEvent.click(pill, { button: "right" });
  // An older Jarvis omits the field, so its menu is unchanged.
  await expect.poll(menuLabels).toEqual(["Pause Jarvis", "Turn Off Jarvis"]);

  const missed = page.getByRole("menuitem", { name: "Missed Me", exact: true });
  await bridge.emit({ ...ready, missedReportAvailable: true });
  await expect.poll(menuLabels).toEqual(["Missed Me", "Pause Jarvis", "Turn Off Jarvis"]);
  await expect.element(missed).not.toHaveAttribute("aria-disabled", "true");

  await bridge.emit({ ...ready, captureState: "muted", missedReportAvailable: true });
  await expect.poll(menuLabels).toEqual(["Missed Me", "Resume Jarvis", "Turn Off Jarvis"]);
  await expect.element(missed).not.toHaveAttribute("aria-disabled", "true");

  await bridge.emit({ ...ready, missedReportAvailable: false });
  await expect.poll(menuLabels).toEqual(["Missed Me", "Pause Jarvis", "Turn Off Jarvis"]);
  await expect.element(missed).toHaveAttribute("aria-disabled", "true");
  await act(async () => (missed.element() as HTMLElement).click());
  expect(bridge.control).not.toHaveBeenCalled();

  await bridge.emit({ availability: "offline", captureState: null });
  await expect.poll(menuLabels).toEqual(["Start Jarvis"]);
});

it("sends one Missed Me request from the keyboard and says what became of it", async () => {
  const status = {
    availability: "connected",
    captureState: "ready",
    missedReportAvailable: true,
  } as const;
  const applied = { ok: true, outcome: "applied", status } as const;
  const rejected = { ok: false, outcome: "rejected", status } as const;
  const id = "c78fef68-7ed0-43e1-95b5-0ef032f86146";
  using bridge = mockJarvisBridge(status);
  await using screen = await render(
    <ToastProvider>
      <LivePill />
    </ToastProvider>,
  );
  const pill = screen.container.querySelector<HTMLElement>("[data-running-agents]")!;
  await expect.poll(() => pill.dataset.jarvisState).toBe("ready");
  const toastTexts = () =>
    [
      ...document.querySelectorAll('[data-slot="toast-title"], [data-slot="toast-description"]'),
    ].map((node) => node.textContent);

  const cases: ReadonlyArray<readonly [JarvisControlResult | Error, string, string]> = [
    [
      { ...applied, missedReport: { id, seconds: 120, heard: ["hey chase", "<b>a jace</b>"] } },
      "Saved the last 2 minutes",
      "Jarvis heard: “hey chase”, “<b>a jace</b>”",
    ],
    [
      { ...applied, missedReport: { id, seconds: 45, heard: [] } },
      "Saved the last 45 seconds",
      "Jarvis didn't hear anything close to a start phrase",
    ],
    [
      { ...rejected, missedReason: "history_off" },
      "Nothing was saved",
      "Jarvis debug history is turned off.",
    ],
    [
      new Error("bridge failed"),
      "Could not confirm the report",
      "Jarvis may or may not have saved it.",
    ],
    [
      { ...rejected, missedReason: "nothing_recorded" },
      "Nothing was saved",
      "Jarvis has no recent audio to keep.",
    ],
    [
      { ...rejected, missedReason: "storage_full" },
      "Nothing was saved",
      "Jarvis is out of storage space for reports.",
    ],
    [
      { ok: false, outcome: "unknown", status },
      "Could not confirm the report",
      "Jarvis may or may not have saved it.",
    ],
  ];
  for (const [index, [result, title, description]] of cases.entries()) {
    if (result instanceof Error) bridge.control.mockRejectedValueOnce(result);
    else bridge.control.mockResolvedValueOnce(result);
    await act(async () => pill.focus());
    const missed = page.getByRole("menuitem", { name: "Missed Me", exact: true });
    {
      // On the first reopen, press ArrowDown before the browser paints the next frame.
      using frames = index === 1 ? fakeTimers() : null;
      await userEvent.keyboard("{Shift>}{F10}{/Shift}");
      await expect.element(missed).toBeVisible();
      await userEvent.keyboard("{ArrowDown}");
      if (frames) await act(() => vi.advanceTimersToNextFrame());
    }
    await expect.element(missed).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    // The newest toast comes first.
    await expect.poll(() => toastTexts().slice(0, 2)).toEqual([title, description]);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    await expect.element(page.elementLocator(pill)).toHaveFocus();
    expect(bridge.control).toHaveBeenCalledTimes(index + 1);
    expect(bridge.control).toHaveBeenLastCalledWith({ action: "report_missed" });
  }
});

it("persists running-agents pill default style, backing, and Jarvis recording style controls", async () => {
  using _reset = useBoardAppearanceReset();
  function Fixture() {
    const controls = useThreadBoardAppearanceControls();
    return (
      <RunningAgentsPillAppearanceControls
        appearance={controls.appearance}
        onSet={controls.set}
        onPatch={controls.patch}
      />
    );
  }

  await using screen = await render(<Fixture />, { router: false });
  const previewPills = () =>
    [
      ...screen.container.querySelectorAll<HTMLElement>("[data-running-agents-pill]"),
    ] as HTMLElement[];

  expect(previewPills()).toHaveLength(3);
  expect(previewPills()[0]!.dataset.runningAgentsDefaultStyle).toBe("d3");
  expect(previewPills()[2]!.dataset.jarvisRecordingStyle).toBe("solid-red");

  await screen.getByRole("button", { name: "Sky blue (D2)" }).click();
  await screen.getByRole("button", { name: "Mic + live dot (D)" }).click();
  expect(previewPills()[0]!.dataset.runningAgentsDefaultStyle).toBe("d2");
  expect(previewPills()[2]!.dataset.jarvisRecordingStyle).toBe("mic-morph");
  expect(previewPills()[2]!.querySelector("[data-jarvis-rec-dot]")).not.toBeNull();

  await screen.getByRole("button", { name: "Reset agents pill and Jarvis appearance" }).click();
  expect(previewPills()[0]!.dataset.runningAgentsDefaultStyle).toBe("d3");
  expect(previewPills()[2]!.dataset.jarvisRecordingStyle).toBe("solid-red");
  expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();
});
