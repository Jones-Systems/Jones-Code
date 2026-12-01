import "../../index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { TooltipProvider } from "../../components/ui/tooltip";
import { summarizeRunningAgents, type MachineRunningAgentsInput } from "./model";
import { RunningAgentsPill } from "./RunningAgentsPill";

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

async function renderPill(machines: ReadonlyArray<MachineRunningAgentsInput>) {
  const container = document.createElement("div");
  const screen = await render(
    <TooltipProvider>
      <RunningAgentsPill summary={summarizeRunningAgents(machines)} />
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

it("shows the running total and each machine's breakdown on hover and focus", async () => {
  const { screen, pill } = await renderPill([
    machine("Studio Laptop", { agents: 2, subagents: 3, needsInput: 1, queued: 0 }),
    machine("Build Server", { agents: 1, subagents: 0, needsInput: 0, queued: 2 }),
    machine("Spare Desktop", { agents: 0, subagents: 0, needsInput: 0, queued: 0 }),
    machine("Office Box", null),
    machine("Retired Box", null, false),
  ]);
  await using _screen = screen;

  expect(pill.textContent).toBe("6?");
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
