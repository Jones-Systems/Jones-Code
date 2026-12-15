/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import "../../jones/sidebarAppearance/sidebarAppearance.cards.css";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { NonSortableThreadRow } from "./SidebarThreadRow";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";

const state = vi.hoisted(() => ({ live: null as SidebarThreadSummary | null }));
vi.mock("@dnd-kit/sortable", async (original) => ({
  ...(await original<typeof import("@dnd-kit/sortable")>()),
  useSortable: () => {
    throw new Error("Workstream rows must not register with the native sorter");
  },
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadShell: () => state.live,
}));

function rowProps(
  overrides: Partial<ComponentProps<typeof NonSortableThreadRow>> = {},
): ComponentProps<typeof NonSortableThreadRow> {
  const noop = () => undefined;
  return {
    thread: makeThreadFixture({ title: "Quiet shell title", branch: null, worktreePath: null }),
    variant: "card",
    variantAction: "settle",
    settlementSupported: false,
    snoozeSupported: false,
    pinningSupported: false,
    multiplePullRequestsSupported: false,
    isPinned: false,
    dropVerb: null,
    dragOverPinned: false,
    sweepAction: null,
    snoozeWakeLabelText: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    readOpensPullRequestsInRightPanel: () => false,
    jumpLabel: null,
    environmentLabel: "Synthetic environment",
    environmentMachine: "server",
    project: null,
    projectDisplayName: null,
    providerEntryByInstanceId: new Map(),
    timestampFormat: "locale",
    onThreadClick: noop,
    onThreadActivate: noop,
    onStartRename: noop,
    onRenameTitleChange: noop,
    onCommitRename: noop,
    onCancelRename: noop,
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: noop,
    onSettle: noop,
    onActionSweepStart: noop,
    onUnsettle: noop,
    onSnooze: noop,
    onUnsnooze: noop,
    onUnpin: noop,
    onAcknowledgeWoke: noop,
    ...overrides,
  };
}

it("renders live Workstream row updates and activation without a native sortable registration", async () => {
  state.live = null;
  const click = vi.fn();
  const props = rowProps({ onThreadClick: click });
  const { thread } = props;
  try {
    await using screen = await render(
      <ul>
        <NonSortableThreadRow {...props} />
      </ul>,
    );
    expect(screen.container.textContent).toContain("Quiet shell title");
    state.live = { ...thread, title: "Latest live title" };
    await screen.rerender(
      <ul>
        <NonSortableThreadRow {...props} thread={{ ...thread }} />
      </ul>,
    );
    expect(screen.container.textContent).toContain("Latest live title");
    expect(screen.container.textContent).not.toContain("Quiet shell title");
    await act(() =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-card"]')!.click(),
    );
    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.calls[0]?.[1]).toEqual({
      environmentId: thread.environmentId,
      threadId: thread.id,
    });
  } finally {
    state.live = null;
  }
});

it.each([undefined, DEFAULT_SIDEBAR_ROW_LAYOUT])(
  "fills the ordinary card and puts Routed immediately beside the location",
  async (layout) => {
    const props = rowProps({
      environmentLabel: "Laptop",
      environmentMachine: "laptop",
      ...(layout ? { layout } : {}),
    });
    const ui = (isRoutedUnseen: boolean, isActive = false) => (
      <ul
        data-jones-thread-board
        style={{ width: 240, "--jones-board-section-accent": "#6495ed" } as React.CSSProperties}
      >
        <NonSortableThreadRow {...props} isRoutedUnseen={isRoutedUnseen} isActive={isActive} />
      </ul>
    );
    await using screen = await render(ui(false));
    const surface = screen.container.querySelector<HTMLElement>(
      "[data-jones-sidebar-card-surface]",
    )!;
    const background = getComputedStyle(surface).backgroundColor;
    const normalOutline = getComputedStyle(surface, "::after");
    const outlineWidth = normalOutline.borderTopWidth;
    const outlineColor = normalOutline.borderTopColor;
    const height = surface.getBoundingClientRect().height;
    await screen.rerender(ui(true));
    const pill = surface.querySelector<HTMLElement>('[data-jones-routed-pill="true"]')!;
    const location = surface.querySelector<HTMLElement>("[data-jones-device-label]")!;
    expect(location.textContent).toBe("Laptop");
    expect(location.nextElementSibling).toBe(pill);
    expect(pill.textContent).toBe("Routed");
    expect(pill.getBoundingClientRect().left - location.getBoundingClientRect().right).toBeLessThan(
      10,
    );
    expect(surface.dataset.jonesRoutedUnseen).toBe("true");
    expect(surface.getAttribute("aria-current")).toBeNull();
    const routedBackground = getComputedStyle(surface).backgroundColor;
    expect(routedBackground).not.toBe(background);
    expect(getComputedStyle(surface, "::after").borderTopColor).not.toBe(outlineColor);
    expect(getComputedStyle(surface, "::after").borderTopWidth).toBe(outlineWidth);
    expect(surface.getBoundingClientRect().height).toBe(height);
    await screen.rerender(ui(true, true));
    expect(surface.getAttribute("aria-current")).toBe("page");
    expect(getComputedStyle(surface).backgroundColor).not.toBe(routedBackground);
  },
);

it("still renders Routed when the device label or the environment token is absent", async () => {
  const props = rowProps({ environmentLabel: null, isRoutedUnseen: true });
  const layout = {
    ...DEFAULT_SIDEBAR_ROW_LAYOUT,
    bottom: DEFAULT_SIDEBAR_ROW_LAYOUT.bottom.filter((token) => token.id !== "environment"),
  };
  const ui = (row: typeof props) => (
    <ul>
      <NonSortableThreadRow {...row} />
    </ul>
  );
  await using screen = await render(ui(props));
  const pill = () => screen.container.querySelector('[data-jones-routed-pill="true"]');
  expect(pill()?.textContent).toBe("Routed");
  expect(screen.container.querySelector("[data-jones-device-label]")).toBeNull();
  await screen.rerender(ui({ ...props, environmentLabel: "Laptop", layout }));
  expect(pill()?.textContent).toBe("Routed");
  expect(screen.container.querySelector("[data-jones-device-label]")).toBeNull();
});
