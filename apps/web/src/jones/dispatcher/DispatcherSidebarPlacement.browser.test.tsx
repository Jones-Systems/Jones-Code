/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import Sidebar from "../../components/Sidebar";
import { SidebarProvider } from "../../components/ui/sidebar";
import { makeThreadFixture } from "../../test-fixtures";
import {
  personalWorkstreamsController,
  usePersonalWorkstreams,
} from "../../state/workstreamsPersonal";
import type { DispatcherHost } from "./model";
import { useDispatcherHosts } from "./useDispatcherHosts";

const environmentId = EnvironmentId.make("dispatcher-fixture");
const miniEnvironmentId = EnvironmentId.make("dispatcher-mini");
const threadId = ThreadId.make("dispatcher-thread");
const olderRetiredThreadId = ThreadId.make("older-retired-dispatcher-thread");
const miniThreadId = ThreadId.make("mini-dispatcher-thread");
const rotatedThreadId = ThreadId.make("rotated-dispatcher-thread");
const dispatcherFixture = makeThreadFixture({
  environmentId,
  id: threadId,
  title: "Dispatcher-12/15",
});
const olderRetiredFixture = makeThreadFixture({
  environmentId,
  id: olderRetiredThreadId,
  title: "Dispatcher-12/14",
});
const standbyFixture = makeThreadFixture({
  environmentId: miniEnvironmentId,
  id: miniThreadId,
  title: "Dispatcher-12/10",
});
const fixture = makeThreadFixture({
  environmentId,
  id: ThreadId.make("normal-thread"),
  title: "Normal active thread",
});

vi.mock("./useDispatcherHosts", () => ({
  retryDispatcherSlot: vi.fn(),
  useDispatcherHosts: vi.fn(),
  useRotateDispatcher: () => vi.fn(),
}));
vi.mock(import("../../state/workstreamsPersonal"), async (original) => ({
  ...(await original()),
  usePersonalWorkstreams: vi.fn(),
}));
vi.mock(import("../navigation/steadySidebar"), async (original) => ({
  ...(await original()),
  useSteadySidebarThreads: () => [dispatcherFixture, olderRetiredFixture, standbyFixture, fixture],
  sidebarRowsAreHeld: () => false,
}));
vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

it.each([true, false])(
  "places Dispatcher at the active section with Workstreams enabled=%s",
  async (enabled) => {
    const state: ReturnType<typeof usePersonalWorkstreams>["state"] = {
      workstreams: [
        {
          id: "personal",
          name: "Personal",
          lifecycle: "active",
          color: null,
          orderKey: "a",
          createdAt: fixture.createdAt,
          updatedAt: fixture.updatedAt,
        },
      ],
      environments: enabled
        ? [{ environmentId, status: "ready", confirmed: true, workstreamCount: 1 }]
        : [],
      assignmentsByThreadKey: new Map(),
      pendingThreadKeys: new Set(),
      canCreate: false,
      canSnooze: false,
    };
    vi.mocked(usePersonalWorkstreams).mockReturnValue({
      state,
      controller: { ...personalWorkstreamsController, state: Atom.make(state) },
    });
    vi.mocked(useDispatcherHosts).mockReturnValue({
      hosts: [
        {
          environmentId,
          label: "Mac mini (2)",
          available: true,
          canRotate: true,
          slot: {
            slot: "primary",
            status: "ready",
            revision: 1,
            previousThreadId: null,
            modelSummary: null,
            binding: {
              threadId,
              projectId: dispatcherFixture.projectId,
              threadCreatedAt: dispatcherFixture.createdAt,
              updatedAt: dispatcherFixture.updatedAt,
              threadTitle: dispatcherFixture.title,
            },
          },
        } satisfies DispatcherHost,
        {
          environmentId: miniEnvironmentId,
          label: "Standby Mini",
          available: true,
          canRotate: true,
          slot: {
            slot: "primary",
            status: "ready",
            revision: 1,
            previousThreadId: null,
            modelSummary: null,
            binding: {
              threadId: miniThreadId,
              projectId: standbyFixture.projectId,
              threadCreatedAt: standbyFixture.createdAt,
              updatedAt: standbyFixture.updatedAt,
              threadTitle: standbyFixture.title,
            },
          },
        } satisfies DispatcherHost,
      ],
      isReady: true,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const card = screen.getByRole("button", { name: /Dispatcher Mac mini/ });
    await expect.element(card).toBeVisible();
    await expect
      .element(screen.getByText("Dispatcher-12/15", { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Dispatcher-12/10", { exact: true }))
      .not.toBeInTheDocument();
    const element = card.element();
    const follows = (first: Element, next: Element) =>
      (first.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    if (enabled) {
      expect(follows(screen.getByText("Workstreams", { exact: true }).element(), element)).toBe(
        true,
      );
      expect(
        follows(
          element,
          screen.getByRole("button", { name: /Collapse Unassigned|Expand Unassigned/ }).element(),
        ),
      ).toBe(true);
    } else {
      await expect
        .element(screen.getByText("Workstreams", { exact: true }))
        .not.toBeInTheDocument();
      expect(
        follows(element, screen.getByText("Normal active thread", { exact: true }).element()),
      ).toBe(true);
    }
    const navigate = vi.spyOn(screen.router!, "navigate");
    await userEvent.click(card);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });

    // Rotating to a different backing thread keeps retired Dispatcher threads hidden from regular
    // sidebar lists (both via `slot.history` and via `previousThreadId` fallback) while keeping
    // them discoverable through sidebar search.
    vi.mocked(useDispatcherHosts).mockReturnValue({
      hosts: [
        {
          environmentId,
          label: "Mac mini (2)",
          available: true,
          canRotate: true,
          slot: {
            slot: "primary",
            status: "ready",
            revision: 2,
            previousThreadId: threadId,
            modelSummary: null,
            binding: {
              threadId: rotatedThreadId,
              projectId: dispatcherFixture.projectId,
              threadCreatedAt: dispatcherFixture.createdAt,
              updatedAt: dispatcherFixture.updatedAt,
              threadTitle: "Dispatcher-12/16",
            },
            history: [
              {
                threadId,
                threadCreatedAt: dispatcherFixture.createdAt,
                title: dispatcherFixture.title,
                retiredAt: dispatcherFixture.updatedAt,
              },
              {
                threadId: olderRetiredThreadId,
                threadCreatedAt: olderRetiredFixture.createdAt,
                title: olderRetiredFixture.title,
                retiredAt: dispatcherFixture.createdAt,
              },
            ],
          },
        } satisfies DispatcherHost,
        {
          environmentId: miniEnvironmentId,
          label: "Standby Mini",
          available: true,
          canRotate: true,
          slot: {
            slot: "primary",
            status: "ready",
            revision: 1,
            previousThreadId: null,
            modelSummary: null,
            binding: {
              threadId: miniThreadId,
              projectId: standbyFixture.projectId,
              threadCreatedAt: standbyFixture.createdAt,
              updatedAt: standbyFixture.updatedAt,
              threadTitle: standbyFixture.title,
            },
          },
        } satisfies DispatcherHost,
      ],
      isReady: true,
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const expandUnassigned = screen.getByRole("button", { name: /Expand Unassigned/ });
    if (enabled && expandUnassigned.elements().length > 0) {
      await userEvent.click(expandUnassigned);
    }
    await expect
      .element(screen.getByText("Dispatcher-12/15", { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Dispatcher-12/14", { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Dispatcher-12/10", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Normal active thread", { exact: true })).toBeVisible();

    // Searching in the sidebar still finds retired Dispatcher threads and opens them on click.
    const searchInput = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(searchInput, "Dispatcher-12/15");
    const retiredMatch = screen.getByText("Dispatcher-12/15", { exact: true });
    await expect.element(retiredMatch).toBeVisible();
    navigate.mockClear();
    await userEvent.click(retiredMatch);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  },
);
