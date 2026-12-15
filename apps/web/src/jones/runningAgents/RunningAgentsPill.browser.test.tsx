import "../../index.css";
import { EnvironmentId, type JarvisStatusSnapshot } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { TooltipProvider } from "../../components/ui/tooltip";
import { RunningAgentsPillAppearanceControls } from "../sidebarAppearance/RunningAgentsPillAppearanceControls";
import {
  THREAD_BOARD_APPEARANCE_KEY,
  type ResolvedRunningAgentsPillAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useThreadBoardAppearanceControls } from "../sidebarAppearance/useThreadBoardAppearance";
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
  const screen = await render(
    <TooltipProvider>
      <RunningAgentsPill
        summary={summarizeRunningAgents(machines)}
        jarvisStatus={options?.jarvisStatus ?? null}
        appearance={options?.appearance}
      />
    </TooltipProvider>,
    { container, router: false },
  );
  await expect.poll(() => container.querySelector("[data-running-agents]")).not.toBeNull();
  return { screen, pill: container.querySelector<HTMLElement>("[data-running-agents]")! };
}

const popup = () => document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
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
