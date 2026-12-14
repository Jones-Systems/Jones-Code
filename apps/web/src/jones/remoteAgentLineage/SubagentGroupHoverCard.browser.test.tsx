/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { useState } from "react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render as renderTest } from "../../../test/render";
import { TooltipProvider } from "../../components/ui/tooltip";

const state = vi.hoisted(() => ({
  environments: [] as Array<{
    environmentId: string;
    label: string;
    displayLabel: string;
    serverConfig?: { environment: { platform: { machine: string } } };
  }>,
  providersByEnvironment: new Map<
    string,
    Array<{ instanceId: string; driver: string; displayName: string }>
  >(),
  shells: [] as Array<{
    environmentId: string;
    source: {
      id: string;
      lineage: {
        parentThreadId: string | null;
        relationshipToParent: "subagent" | null;
        forkedFromThreadId: null;
        sideChat: false;
      };
      delegatedFrom?: { environmentId: string; threadId: string; title: string };
      status: "running" | "idle";
      activityRunStatus: "running" | null;
    };
  }>,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: string) =>
    state.environments.find((env) => env.environmentId === id) ?? null) as never,
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    environments: state.environments,
    presentationById: new Map(),
  })) as never,
  useEnvironmentProviders: (() => state.providersByEnvironment) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShells: (() => state.shells) as never,
}));

import { SubagentEnvironmentBadge } from "./SubagentEnvironmentBadge";
import { SubagentGroupHoverTooltip } from "./SubagentGroupHoverCard";
import { SubagentHoverTooltip } from "./SubagentHoverTooltip";

it("renders bare colorful environment emojis on subagent avatars including Laptop", async () => {
  state.environments = [
    {
      environmentId: "laptop-env",
      label: "Laptop",
      displayLabel: "Laptop",
      serverConfig: { environment: { platform: { machine: "laptop" } } },
    },
    {
      environmentId: "vps-env",
      label: "VPS",
      displayLabel: "VPS",
      serverConfig: { environment: { platform: { machine: "cloud" } } },
    },
    {
      environmentId: "test-env",
      label: "Test Server",
      displayLabel: "Test Server",
      serverConfig: { environment: { platform: { machine: "linux" } } },
    },
    {
      environmentId: "mini-env",
      label: "MJones's Mac mini (2)",
      displayLabel: "Mac mini (2)",
      serverConfig: { environment: { platform: { machine: "mac-mini" } } },
    },
  ];

  await using screen = await renderTest(
    <div>
      <SubagentEnvironmentBadge environmentId={EnvironmentId.make("laptop-env")} />
      <SubagentEnvironmentBadge
        environmentId={EnvironmentId.make("laptop-env")}
        remote={{
          environmentId: EnvironmentId.make("vps-env"),
          threadId: ThreadId.make("vps-t1"),
          label: "VPS",
        }}
      />
      <SubagentEnvironmentBadge
        environmentId={EnvironmentId.make("laptop-env")}
        remote={{
          environmentId: EnvironmentId.make("test-env"),
          threadId: ThreadId.make("test-t1"),
          label: "Test Server",
        }}
      />
      <SubagentEnvironmentBadge
        environmentId={EnvironmentId.make("laptop-env")}
        remote={{
          environmentId: EnvironmentId.make("mini-env"),
          threadId: ThreadId.make("mini-t1"),
          label: "MJones's Mac mini (2)",
        }}
      />
    </div>,
    { router: false },
  );

  const laptopBadge = screen.container.querySelector('[data-subagent-env-badge="laptop-env"]');
  const vpsBadge = screen.container.querySelector('[data-subagent-env-badge="vps-env"]');
  const testBadge = screen.container.querySelector('[data-subagent-env-badge="test-env"]');
  const miniBadge = screen.container.querySelector('[data-subagent-env-badge="mini-env"]');

  expect(laptopBadge?.textContent).toBe("🏡");
  expect(vpsBadge?.textContent).toBe("🧠");
  expect(testBadge?.textContent).toBe("🤖");
  expect(miniBadge?.textContent).toBe("🍎");
  expect(laptopBadge?.className).not.toContain("rounded-full");
  expect(laptopBadge?.className).toContain("text-4xs");
});

it("shows per-environment provider breakdown and descendant active total on hover", async () => {
  state.environments = [
    {
      environmentId: "laptop-env",
      label: "Laptop",
      displayLabel: "Laptop",
      serverConfig: { environment: { platform: { machine: "laptop" } } },
    },
    {
      environmentId: "vps-env",
      label: "VPS",
      displayLabel: "VPS",
      serverConfig: { environment: { platform: { machine: "cloud" } } },
    },
  ];
  state.providersByEnvironment = new Map([
    ["laptop-env", [{ instanceId: "ag-1", driver: "antigravity", displayName: "Antigravity" }]],
    [
      "vps-env",
      [
        { instanceId: "codex-1", driver: "codex", displayName: "Wallace Codex" },
        { instanceId: "claude-1", driver: "claudeAgent", displayName: "Jace Claude" },
      ],
    ],
  ]);
  state.shells = [
    {
      environmentId: "vps-env",
      source: {
        id: "vps-1",
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          forkedFromThreadId: null,
          sideChat: false,
        },
        status: "running",
        activityRunStatus: "running",
      },
    },
    {
      environmentId: "vps-env",
      source: {
        id: "vps-1-child-1",
        lineage: {
          parentThreadId: "vps-1",
          relationshipToParent: "subagent",
          forkedFromThreadId: null,
          sideChat: false,
        },
        status: "running",
        activityRunStatus: "running",
      },
    },
    {
      environmentId: "vps-env",
      source: {
        id: "vps-1-child-2",
        lineage: {
          parentThreadId: "vps-1",
          relationshipToParent: "subagent",
          forkedFromThreadId: null,
          sideChat: false,
        },
        status: "running",
        activityRunStatus: "running",
      },
    },
  ];

  await using screen = await renderTest(
    <TooltipProvider delay={0}>
      <SubagentGroupHoverTooltip
        parentEnvironmentId={EnvironmentId.make("laptop-env")}
        label="3 subagents"
        statusSummary="3 working"
        agents={[
          {
            providerInstanceId: ProviderInstanceId.make("codex-1"),
            driver: ProviderDriverKind.make("codex"),
            status: "running",
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("vps-env"),
              threadId: ThreadId.make("vps-1"),
              label: "VPS",
            },
          },
          {
            providerInstanceId: ProviderInstanceId.make("claude-1"),
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "running",
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("vps-env"),
              threadId: ThreadId.make("vps-2"),
              label: "VPS",
            },
          },
          {
            providerInstanceId: ProviderInstanceId.make("ag-1"),
            driver: ProviderDriverKind.make("antigravity"),
            status: "running",
            childThreadId: ThreadId.make("laptop-1"),
          },
        ]}
        trigger={<button type="button">3 subagents</button>}
      />
    </TooltipProvider>,
    { router: false },
  );

  const trigger = screen.container.querySelector("button")!;
  await userEvent.hover(trigger);

  await vi.waitFor(() => {
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).toContain("3 subagents (5 active)");
    expect(bodyText).toContain("🧠");
    expect(bodyText).toContain("VPS");
    expect(bodyText).toContain("2 (4)");
    expect(bodyText).toContain("1 Claude · 1 Codex");
    expect(bodyText).toContain("🏡");
    expect(bodyText).toContain("Laptop");
    expect(bodyText).toContain("1 Antigravity");
  });
});

it("positions the grouped hover card directly above the hovered icon instead of offset right or centered", async () => {
  state.environments = [
    {
      environmentId: "laptop-env",
      label: "Laptop",
      displayLabel: "Laptop",
      serverConfig: { environment: { platform: { machine: "laptop" } } },
    },
  ];
  state.providersByEnvironment = new Map([
    ["laptop-env", [{ instanceId: "codex-1", driver: "codex", displayName: "Wallace Codex" }]],
  ]);
  state.shells = [];

  await using screen = await renderTest(
    <TooltipProvider delay={0}>
      <div className="px-8 pt-44 pb-8">
        <SubagentGroupHoverTooltip
          parentEnvironmentId={EnvironmentId.make("laptop-env")}
          label="2 subagents"
          statusSummary="2 working"
          agents={[
            {
              providerInstanceId: ProviderInstanceId.make("codex-1"),
              driver: ProviderDriverKind.make("codex"),
              status: "running",
              childThreadId: ThreadId.make("laptop-1"),
            },
          ]}
          trigger={
            <button
              type="button"
              style={{ width: 680 }}
              className="flex items-center justify-between py-2 text-left"
            >
              <span className="mr-auto inline-flex items-center gap-2.5 pr-1">
                <span data-testid="group-icons" className="inline-flex size-6 items-center">
                  JC
                </span>
                <span>2 subagents</span>
              </span>
              <span>1m 17s</span>
            </button>
          }
        />
      </div>
    </TooltipProvider>,
    { router: false },
  );

  const icons = screen.container.querySelector<HTMLElement>('[data-testid="group-icons"]')!;
  const trigger = screen.container.querySelector<HTMLElement>("button")!;
  await userEvent.hover(icons);

  await vi.waitFor(() => {
    const popup = document.body.querySelector<HTMLElement>(
      '[data-slot="tooltip-popup"][data-open]',
    );
    expect(popup).not.toBeNull();
    const iconsRect = icons.getBoundingClientRect();
    const triggerRect = trigger.getBoundingClientRect();
    const popupRect = popup!.getBoundingClientRect();
    expect(triggerRect.width).toBeGreaterThanOrEqual(600);
    // Directly above the icons and flush with the row's start edge (not shifted right or centered).
    expect(Math.abs(popupRect.left - triggerRect.left)).toBeLessThanOrEqual(16);
    expect(popupRect.left).toBeLessThanOrEqual(iconsRect.right);
    expect(popupRect.bottom).toBeLessThanOrEqual(triggerRect.top);
    expect(triggerRect.top - popupRect.bottom).toBeLessThanOrEqual(16);
  });
});

it("keeps hover details working after a subagent row transitions from non-interactive div to button", async () => {
  let setOpenable!: (value: boolean) => void;
  function TransitionHarness() {
    const [openable, _setOpenable] = useState(false);
    setOpenable = _setOpenable;
    return (
      <TooltipProvider delay={0}>
        <div className="px-8 pt-44 pb-8">
          <SubagentHoverTooltip
            delay={20}
            triggerKey={openable ? "interactive" : "static"}
            trigger={
              openable ? (
                <button
                  type="button"
                  data-testid="subagent-row"
                  style={{ width: 680 }}
                  className="flex items-center gap-2.5 px-2 py-1.5 text-left"
                >
                  <span data-testid="subagent-icon" className="inline-flex size-6 shrink-0">
                    MC
                  </span>
                  <span data-testid="subagent-title" className="flex-1">
                    Remote task on Mac mini
                  </span>
                </button>
              ) : (
                <div
                  data-testid="subagent-row"
                  style={{ width: 680 }}
                  className="flex items-center gap-2.5 px-2 py-1.5 text-left"
                >
                  <span data-testid="subagent-icon" className="inline-flex size-6 shrink-0">
                    MC
                  </span>
                  <span data-testid="subagent-title" className="flex-1">
                    Remote task on Mac mini
                  </span>
                </div>
              )
            }
          >
            <div>Remote subagent hover details</div>
          </SubagentHoverTooltip>
        </div>
      </TooltipProvider>
    );
  }

  await using screen = await renderTest(<TransitionHarness />, { router: false });
  expect(screen.container.querySelector('[data-testid="subagent-row"]')?.tagName).toBe("DIV");

  await act(() => {
    setOpenable(true);
  });
  const row = screen.container.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
  const icon = screen.container.querySelector<HTMLElement>('[data-testid="subagent-icon"]')!;
  expect(row.tagName).toBe("BUTTON");

  await userEvent.hover(icon);
  await vi.waitFor(() => {
    const popup = document.body.querySelector<HTMLElement>(
      '[data-slot="tooltip-popup"][data-open]',
    );
    expect(popup?.textContent).toContain("Remote subagent hover details");
    const rowRect = row.getBoundingClientRect();
    const popupRect = popup!.getBoundingClientRect();
    expect(Math.abs(popupRect.left - rowRect.left)).toBeLessThanOrEqual(16);
    expect(popupRect.bottom).toBeLessThanOrEqual(rowRect.top);
  });
});

it("anchors a wide single-subagent hover card near the hovered position on the row", async () => {
  await page.viewport(1024, 600);
  await using screen = await renderTest(
    <TooltipProvider delay={0}>
      <div className="px-8 pt-44 pb-8">
        <SubagentHoverTooltip
          delay={20}
          trigger={
            <button
              type="button"
              data-testid="wide-subagent-row"
              style={{ width: 720 }}
              className="flex items-center justify-between px-2 py-1.5 text-left"
            >
              <span data-testid="row-icon" className="inline-flex size-6 shrink-0">
                AN
              </span>
              <span data-testid="row-mid" className="mx-auto px-4">
                Hide scrollbars
              </span>
              <span data-testid="row-end" className="shrink-0">
                2m 04s
              </span>
            </button>
          }
        >
          <div>Subagent details card</div>
        </SubagentHoverTooltip>
      </div>
    </TooltipProvider>,
    { router: false },
  );

  const row = screen.container.querySelector<HTMLElement>('[data-testid="wide-subagent-row"]')!;
  const icon = screen.container.querySelector<HTMLElement>('[data-testid="row-icon"]')!;
  const mid = screen.container.querySelector<HTMLElement>('[data-testid="row-mid"]')!;

  await userEvent.hover(icon);
  await vi.waitFor(() => {
    const popup = document.body.querySelector<HTMLElement>(
      '[data-slot="tooltip-popup"][data-open]',
    );
    expect(popup).not.toBeNull();
    const rowRect = row.getBoundingClientRect();
    const popupRect = popup!.getBoundingClientRect();
    expect(Math.abs(popupRect.left - rowRect.left)).toBeLessThanOrEqual(16);
  });

  await userEvent.unhover(icon);
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-slot="tooltip-popup"][data-open]')).toBeNull();
  });

  await userEvent.hover(mid);
  await vi.waitFor(() => {
    const popup = document.body.querySelector<HTMLElement>(
      '[data-slot="tooltip-popup"][data-open]',
    );
    expect(popup).not.toBeNull();
    const midRect = mid.getBoundingClientRect();
    const midCenterX = midRect.left + midRect.width / 2;
    const popupRect = popup!.getBoundingClientRect();
    expect(popupRect.left).toBeLessThanOrEqual(midCenterX);
    expect(popupRect.right).toBeGreaterThanOrEqual(midCenterX);
  });
});
