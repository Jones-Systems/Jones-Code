/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { act, render } from "../../../test/render";
import { ChatHeader } from "../../components/chat/ChatHeader";
import { useRegisterWorkstreamThreadReveal, useThreadSidebarReveal } from "./threadSidebarFocus";

const environmentId = EnvironmentId.make("env-thread-focus");
const threadId = ThreadId.make("thread-focus-target");
const threadRef = scopeThreadRef(environmentId, threadId);
const threadKey = scopedThreadKey(threadRef);

function ThreadFocusHarness({
  openSidebar,
  clearSearch,
  revealWorkstreamThread,
  showRow = true,
  snoozedWorkstreamId = null,
  expandSnoozedShelf,
}: {
  openSidebar: () => void;
  clearSearch: () => void;
  revealWorkstreamThread?: (key: string) => void;
  showRow?: boolean;
  snoozedWorkstreamId?: string | null;
  expandSnoozedShelf?: () => void;
}) {
  useThreadSidebarReveal({
    openSidebar,
    clearSearch,
    snoozedWorkstreamIdForThread: () => snoozedWorkstreamId,
    expandSnoozedShelf,
  });
  useRegisterWorkstreamThreadReveal((key) => {
    revealWorkstreamThread?.(key);
  });

  return (
    <div>
      <ChatHeader
        activeThreadEnvironmentId={environmentId}
        activeThreadId={threadId}
        activeThreadTitle="unblock install after cleanup hold"
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <ul>
        {showRow ? (
          <li data-thread-item={threadKey}>
            <div data-sidebar-row={threadKey} style={{ height: 40 }}>
              unblock install after cleanup hold
            </div>
          </li>
        ) : null}
        {snoozedWorkstreamId ? (
          <li data-snoozed-workstream-id={snoozedWorkstreamId} style={{ height: 32 }}>
            Snoozed workstream
          </li>
        ) : null}
      </ul>
    </div>
  );
}

it("centers and highlights the thread in the sidebar on left-click while keeping right-click and chevron for the menu", async () => {
  openMenu.mockClear();
  const openSidebar = vi.fn();
  const clearSearch = vi.fn();
  const revealWorkstreamThread = vi.fn();

  await using screen = await render(
    <ThreadFocusHarness
      openSidebar={openSidebar}
      clearSearch={clearSearch}
      revealWorkstreamThread={revealWorkstreamThread}
    />,
  );

  const row = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${threadKey}"]`)!;
  const scrollIntoView = vi.spyOn(row, "scrollIntoView").mockImplementation(() => {});

  const titleButton = screen.getByRole("button", {
    name: "Focus thread in sidebar: unblock install after cleanup hold",
  });
  await titleButton.click();

  await vi.waitFor(() => {
    expect(scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ block: "center", inline: "nearest" }),
    );
  });
  expect(openSidebar).toHaveBeenCalledTimes(1);
  expect(clearSearch).toHaveBeenCalledTimes(1);
  expect(revealWorkstreamThread).toHaveBeenCalledExactlyOnceWith(threadKey);
  expect(row.getAttribute("data-thread-focus-highlight")).toBe("true");
  expect(openMenu).not.toHaveBeenCalled();

  scrollIntoView.mockClear();
  await userEvent.click(titleButton, { button: "right" });
  expect(openMenu).toHaveBeenCalledTimes(1);
  expect(scrollIntoView).not.toHaveBeenCalled();

  await screen
    .getByRole("button", { name: "Thread actions for unblock install after cleanup hold" })
    .click();
  expect(openMenu).toHaveBeenCalledTimes(2);
  expect(scrollIntoView).not.toHaveBeenCalled();
});

it("expands the snoozed shelf and centers the snoozed workstream row when the thread row is hidden", async () => {
  const openSidebar = vi.fn();
  const clearSearch = vi.fn();
  const expandSnoozedShelf = vi.fn();

  await using screen = await render(
    <ThreadFocusHarness
      openSidebar={openSidebar}
      clearSearch={clearSearch}
      showRow={false}
      snoozedWorkstreamId="ws-snoozed"
      expandSnoozedShelf={expandSnoozedShelf}
    />,
  );

  const snoozedRow = screen.container.querySelector<HTMLElement>(
    '[data-snoozed-workstream-id="ws-snoozed"]',
  )!;
  const scrollIntoView = vi.spyOn(snoozedRow, "scrollIntoView").mockImplementation(() => {});

  await act(() => {
    screen.container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Focus thread in sidebar: unblock install after cleanup hold"]',
      )!
      .click();
  });

  await vi.waitFor(() => {
    expect(scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ block: "center", inline: "nearest" }),
    );
  });
  expect(expandSnoozedShelf).toHaveBeenCalledTimes(1);
  expect(snoozedRow.getAttribute("data-thread-focus-highlight")).toBe("true");
});
