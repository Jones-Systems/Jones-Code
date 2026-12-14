import type {
  PersonalWorkstreamsController,
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { openCommandPalette } from "../../commandPaletteBus";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { CommandPalette } from "../../components/CommandPalette";
import { WorkstreamNativeSidebar } from "../../components/workstreams/WorkstreamNativeSidebar";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { personalWorkstreamsController } from "../../state/workstreamsPersonal";
import { makeThreadFixture } from "../../test-fixtures";
import type { Thread } from "../../types";
import { useWorkstreamSidebarReveal } from "./workstreamSidebarFocus";

const ENV_ID = EnvironmentId.make("env-ws-palette");
const PROJECT_ID = ProjectId.make("project-ws-palette");

const entities = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<Thread>,
}));

vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useVisibleThreadShells: () => entities.threads,
}));

const EMPTY_PERSONAL_STATE: PersonalWorkstreamsState = {
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: false,
};

function makeWorkstream(
  overrides: Partial<PersonalWorkstreamView> & Pick<PersonalWorkstreamView, "id" | "name">,
): PersonalWorkstreamView {
  return {
    lifecycle: "active",
    color: null,
    orderKey: "n",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeSidebarController(state: PersonalWorkstreamsState): PersonalWorkstreamsController {
  return {
    state: Atom.make(state),
    canAssign: () => false,
    create: vi.fn(),
    rename: vi.fn(),
    setColor: vi.fn(),
    setLifecycle: vi.fn(),
    reorder: vi.fn(),
    remove: vi.fn(),
    assign: vi.fn(),
    createAndAssign: vi.fn(),
  };
}

function PaletteSidebarHarness(props: {
  readonly controller: PersonalWorkstreamsController;
  readonly snoozedWorkstreams?: readonly PersonalWorkstreamView[];
  readonly openSidebar: () => void;
  readonly clearSearch: () => void;
  readonly expandSnoozedShelf: () => void;
  readonly includeGutterCopyForId?: string;
}) {
  const snoozed = props.snoozedWorkstreams ?? [];
  useWorkstreamSidebarReveal({
    openSidebar: props.openSidebar,
    clearSearch: props.clearSearch,
    isSnoozedWorkstream: (workstreamId) => snoozed.some((entry) => entry.id === workstreamId),
    expandSnoozedShelf: props.expandSnoozedShelf,
  });

  return (
    <CommandPalette>
      {props.includeGutterCopyForId ? (
        <div data-jones-popout-workstream-sidebar="">
          <div data-workstream-group-slot={props.includeGutterCopyForId}>
            <div data-workstream-header style={{ height: 32 }}>
              Gutter Copy
            </div>
          </div>
        </div>
      ) : null}
      <div data-slot="sidebar">
        <WorkstreamNativeSidebar
          controller={props.controller}
          threads={[] as readonly EnvironmentThreadShell[]}
          snoozedWorkstreams={snoozed}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => false}
          canReorder={() => false}
          reorder={async () => {}}
        />
        <ul>
          {snoozed.map((item) => (
            <li key={item.id} data-snoozed-workstream-id={item.id} style={{ height: 32 }}>
              <button type="button">{item.name}</button>
            </li>
          ))}
        </ul>
      </div>
    </CommandPalette>
  );
}

afterEach(() => {
  appAtomRegistry.set(personalWorkstreamsController.state, EMPTY_PERSONAL_STATE);
  entities.threads = [];
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  localStorage.removeItem("jones:workstreams:named-hidden");
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
});

describe("CommandPalette workstream search", () => {
  it("lists matching workstreams first and centers the sidebar workstream on Enter, ignoring a gutter copy", async () => {
    const billing = makeWorkstream({ id: "ws-billing", name: "Billing Migration" });
    const state: PersonalWorkstreamsState = {
      workstreams: [billing],
      environments: [
        { environmentId: ENV_ID, status: "ready", confirmed: true, workstreamCount: 1 },
      ],
      assignmentsByThreadKey: new Map(),
      pendingThreadKeys: new Set(),
      canCreate: true,
    };
    appAtomRegistry.set(personalWorkstreamsController.state, state);
    entities.threads = [
      makeThreadFixture({
        id: ThreadId.make("thread-billing"),
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        title: "Billing follow-up",
      }),
    ];

    const openSidebar = vi.fn();
    const clearSearch = vi.fn();
    const expandSnoozedShelf = vi.fn();

    await using screen = await render(
      <PaletteSidebarHarness
        controller={makeSidebarController(state)}
        openSidebar={openSidebar}
        clearSearch={clearSearch}
        expandSnoozedShelf={expandSnoozedShelf}
        includeGutterCopyForId={billing.id}
      />,
    );

    const gutterHeader = screen.container.querySelector<HTMLElement>(
      `[data-jones-popout-workstream-sidebar] [data-workstream-group-slot="${billing.id}"] [data-workstream-header]`,
    )!;
    const sidebarHeader = screen.container.querySelector<HTMLElement>(
      `[data-slot="sidebar"] [data-workstream-group-slot="${billing.id}"] [data-workstream-header]`,
    )!;
    const gutterScrollIntoView = vi
      .spyOn(gutterHeader, "scrollIntoView")
      .mockImplementation(() => {});
    const sidebarScrollIntoView = vi
      .spyOn(sidebarHeader, "scrollIntoView")
      .mockImplementation(() => {});

    openCommandPalette({});
    const input = page.getByPlaceholder("Search commands, workstreams, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await userEvent.fill(input, "billing");

    await expect.element(page.getByRole("option").first()).toHaveTextContent(/Billing Migration/);
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(sidebarScrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center", inline: "nearest" }),
      );
    });
    expect(gutterScrollIntoView).not.toHaveBeenCalled();
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(clearSearch).toHaveBeenCalledTimes(1);
    expect(expandSnoozedShelf).not.toHaveBeenCalled();
    expect(sidebarHeader.getAttribute("data-workstream-focus-highlight")).toBe("true");
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("expands the snoozed shelf and centers a snoozed workstream selected from the palette", async () => {
    const snoozed = makeWorkstream({
      id: "ws-snoozed",
      name: "Quarterly Review",
      snoozedAt: "2026-12-01T00:00:00.000Z",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    const state: PersonalWorkstreamsState = {
      workstreams: [snoozed],
      environments: [
        { environmentId: ENV_ID, status: "ready", confirmed: true, workstreamCount: 1 },
      ],
      assignmentsByThreadKey: new Map(),
      pendingThreadKeys: new Set(),
      canCreate: true,
    };
    appAtomRegistry.set(personalWorkstreamsController.state, state);

    const openSidebar = vi.fn();
    const clearSearch = vi.fn();
    const expandSnoozedShelf = vi.fn();

    await using screen = await render(
      <PaletteSidebarHarness
        controller={makeSidebarController(state)}
        snoozedWorkstreams={[snoozed]}
        openSidebar={openSidebar}
        clearSearch={clearSearch}
        expandSnoozedShelf={expandSnoozedShelf}
      />,
    );

    const snoozedRow = screen.container.querySelector<HTMLElement>(
      `[data-snoozed-workstream-id="${snoozed.id}"]`,
    )!;
    const scrollIntoView = vi.spyOn(snoozedRow, "scrollIntoView").mockImplementation(() => {});

    openCommandPalette({});
    const input = page.getByPlaceholder("Search commands, workstreams, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await userEvent.fill(input, "quarterly");

    await expect
      .element(page.getByRole("option").first())
      .toHaveTextContent(/Quarterly Review.*Snoozed/);
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center", inline: "nearest" }),
      );
    });
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(clearSearch).toHaveBeenCalledTimes(1);
    expect(expandSnoozedShelf).toHaveBeenCalledTimes(1);
    expect(snoozedRow.getAttribute("data-workstream-focus-highlight")).toBe("true");
  });
});
