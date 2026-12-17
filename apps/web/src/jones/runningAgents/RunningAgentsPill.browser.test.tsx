import "../../index.css";
import {
  EnvironmentId,
  type DesktopJarvisStatusBridge,
  type JarvisControlRequest,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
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
  },
) {
  const container = document.createElement("div");
  const summary = summarizeRunningAgents(machines);
  const fixture = (jarvisStatus: JarvisStatusSnapshot | null) => (
    <RunningAgentsPill
      summary={summary}
      jarvisStatus={jarvisStatus}
      appearance={options?.appearance}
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
