import { useRef } from "react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render as renderTest } from "../../../test/render";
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

it("positions the hover card beside the compact summary anchor instead of centered above a full-width row", async () => {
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

  function WideRowHarness() {
    const anchorRef = useRef<HTMLSpanElement | null>(null);
    return (
      <div className="p-8">
        <SubagentGroupHoverTooltip
          parentEnvironmentId={EnvironmentId.make("laptop-env")}
          label="3 subagents"
          statusSummary="3 working"
          anchor={anchorRef}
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
              <span
                ref={anchorRef}
                data-testid="summary-anchor"
                className="mr-auto inline-flex items-center gap-2 pr-1"
              >
                3 subagents
              </span>
              <span>3m 45s</span>
            </button>
          }
        />
      </div>
    );
  }

  await using screen = await renderTest(
    <TooltipProvider delay={0}>
      <WideRowHarness />
    </TooltipProvider>,
    { router: false },
  );

  const anchor = screen.container.querySelector('[data-testid="summary-anchor"]')!;
  const trigger = screen.container.querySelector("button")!;
  await userEvent.hover(anchor);

  await vi.waitFor(() => {
    const popup = document.body.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
    expect(popup).not.toBeNull();
    const anchorRect = anchor.getBoundingClientRect();
    const triggerRect = trigger.getBoundingClientRect();
    const popupRect = popup!.getBoundingClientRect();
    expect(triggerRect.width).toBeGreaterThanOrEqual(600);
    expect(popupRect.left).toBeGreaterThanOrEqual(anchorRect.right);
    expect(popupRect.left - anchorRect.right).toBeLessThanOrEqual(16);
    expect(Math.abs(popupRect.top - anchorRect.top)).toBeLessThanOrEqual(16);
  });
});
