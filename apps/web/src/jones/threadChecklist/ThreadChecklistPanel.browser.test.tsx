import {
  IsoDateTime,
  summarizeThreadChecklist,
  ThreadId,
  type ThreadChecklist,
  type ThreadChecklistItem,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ThreadChecklistPanelView,
  type ThreadChecklistPanelCallbacks,
} from "./ThreadChecklistPanel";
import { ThreadDetailsChecklistControlView } from "./ThreadDetailsChecklistControl";

const now = IsoDateTime.make("2026-12-14T19:00:00.000Z");

const seedChecklist = (): ThreadChecklist => ({
  threadId: ThreadId.make("thread-browser-1"),
  title: "Ship checklist",
  revision: 2,
  createdAt: now,
  updatedAt: now,
  items: [
    {
      id: "item-1",
      text: "Run database migrations",
      status: "done",
      section: "Backend",
      note: null,
      position: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    },
    {
      id: "item-2",
      text: "Wait for CI build",
      status: "waiting",
      section: "Verification",
      note: "Linux check running",
      position: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
    {
      id: "item-3",
      text: "Verify browser screenshots",
      status: "blocked",
      section: "Verification",
      note: "Needs updated fixture",
      position: 2,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
  ],
});

function InteractiveChecklistHarness() {
  const [checklist, setChecklist] = useState<ThreadChecklist | null>(seedChecklist);
  const summary = summarizeThreadChecklist(checklist);

  const callbacks: ThreadChecklistPanelCallbacks = {
    onAddItem: async (input) => {
      setChecklist((current) => {
        const base: ThreadChecklist = current ?? {
          threadId: ThreadId.make("thread-browser-1"),
          title: "Checklist",
          revision: 0,
          createdAt: now,
          updatedAt: now,
          items: [],
        };
        const nextItem: ThreadChecklistItem = {
          id: `item-${base.items.length + 1}`,
          text: input.text,
          status: input.status,
          section: input.section ?? null,
          note: input.note ?? null,
          position: base.items.length,
          createdAt: now,
          updatedAt: now,
          completedAt: input.status === "done" ? now : null,
        };
        return {
          ...base,
          revision: base.revision + 1,
          items: [...base.items, nextItem],
        };
      });
      return true;
    },
    onUpdateItem: async (input) => {
      setChecklist((current) => {
        if (!current) return current;
        return {
          ...current,
          revision: current.revision + 1,
          items: current.items.map((item) =>
            item.id === input.itemId
              ? {
                  ...item,
                  ...(input.text !== undefined ? { text: input.text } : {}),
                  ...(input.status !== undefined ? { status: input.status } : {}),
                  ...(input.section !== undefined ? { section: input.section } : {}),
                  ...(input.note !== undefined ? { note: input.note } : {}),
                }
              : item,
          ),
        };
      });
      return true;
    },
    onRemoveItem: async (itemId) => {
      setChecklist((current) => {
        if (!current) return current;
        return {
          ...current,
          revision: current.revision + 1,
          items: current.items.filter((item) => item.id !== itemId),
        };
      });
      return true;
    },
    onReorderItems: async (order) => {
      setChecklist((current) => {
        if (!current) return current;
        const byId = new Map(current.items.map((item) => [item.id, item] as const));
        const nextItems = order
          .map((entry, index) => {
            const item = byId.get(entry.itemId);
            return item ? { ...item, section: entry.section, position: index } : null;
          })
          .filter((item): item is ThreadChecklistItem => item !== null);
        return { ...current, revision: current.revision + 1, items: nextItems };
      });
      return true;
    },
    onSetTitle: async (title) => {
      setChecklist((current) => (current ? { ...current, title } : current));
      return true;
    },
    onClear: async () => {
      setChecklist(null);
      return true;
    },
  };

  return (
    <div className="h-[640px] w-[380px]">
      <ThreadChecklistPanelView
        state={{
          capabilityKnown: true,
          supported: true,
          loading: false,
          failed: false,
          reconnecting: false,
          noAccess: false,
          canEdit: true,
          checklist,
          summary,
        }}
        callbacks={callbacks}
      />
    </div>
  );
}

describe("ThreadChecklist web components", () => {
  it("renders Thread Details checklist entry with progress and invokes onOpen", async () => {
    const onOpen = vi.fn();
    await using screen = await render(
      <ThreadDetailsChecklistControlView
        summary={{ total: 12, done: 3, open: 7, waiting: 1, blocked: 1 }}
        onOpen={onOpen}
      />,
    );
    const button = screen.getByTestId("thread-details-checklist-button");
    await expect.element(button).toBeVisible();
    await expect.element(button).toHaveTextContent("Checklist · 3/12");
    await button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("supports toggling, adding, filtering, editing, and removing items in the side panel", async () => {
    await using screen = await render(<InteractiveChecklistHarness />);

    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("1/3");
    await expect.element(screen.getByText("Backend")).toBeVisible();
    await expect.element(screen.getByText("Verification")).toBeVisible();
    await expect.element(screen.getByText("Linux check running")).toBeVisible();
    await expect.element(screen.getByText("Needs updated fixture")).toBeVisible();

    // Toggle "Wait for CI build" from waiting -> done.
    const checkbox = screen.getByRole("checkbox", { name: 'Mark "Wait for CI build" as done' });
    await checkbox.click();
    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("2/3");

    // Add a new item through the quick-add composer.
    const input = screen.getByTestId("thread-checklist-add-input");
    await userEvent.fill(input, "Merge pull request");
    await screen.getByTestId("thread-checklist-add-submit").click();
    await expect.element(screen.getByText("Merge pull request")).toBeVisible();
    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("2/4");

    // Filter to Waiting/Blocked shows only the blocked item.
    await screen.getByRole("button", { name: /Waiting\/Blocked/ }).click();
    await expect.element(screen.getByText("Verify browser screenshots")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Merge pull request");

    // Back to All, then edit the blocked item to clear its note and set Open.
    await screen.getByRole("button", { name: /^All\s/ }).click();
    const editButtons = screen.getByRole("button", { name: "Edit item" }).all();
    await editButtons[2]!.click();
    await screen.getByRole("button", { name: "Open", exact: true }).click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(screen.getByText("Verify browser screenshots")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Blocked");
  });

  it("moves section-grouped items in visual order even when storage order is interleaved (M1)", async () => {
    const onReorderItems = vi.fn(async () => true);
    const interleavedChecklist: ThreadChecklist = {
      threadId: ThreadId.make("thread-m1"),
      title: "Interleaved",
      revision: 1,
      createdAt: now,
      updatedAt: now,
      items: [
        {
          id: "a",
          text: "Backend A",
          status: "open",
          section: "Backend",
          note: null,
          position: 0,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
        {
          id: "b",
          text: "Verify B",
          status: "open",
          section: "Verify",
          note: null,
          position: 1,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
        {
          id: "c",
          text: "Backend C",
          status: "open",
          section: "Backend",
          note: null,
          position: 2,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
      ],
    };
    await using screen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={{
            capabilityKnown: true,
            supported: true,
            loading: false,
            failed: false,
            reconnecting: false,
            noAccess: false,
            canEdit: true,
            checklist: interleavedChecklist,
            summary: summarizeThreadChecklist(interleavedChecklist),
          }}
          callbacks={{
            onAddItem: async () => true,
            onUpdateItem: async () => true,
            onRemoveItem: async () => true,
            onReorderItems,
            onSetTitle: async () => true,
            onClear: async () => true,
          }}
        />
      </div>,
    );

    // Visual order is Backend A (index 0), Backend C (index 1), Verify B (index 2).
    const editButtons = screen.getByRole("button", { name: "Edit item" }).all();
    await editButtons[1]!.click();
    await screen.getByRole("button", { name: "Move item up" }).click();
    expect(onReorderItems).toHaveBeenCalledWith([
      { itemId: "c", section: "Backend" },
      { itemId: "a", section: "Backend" },
      { itemId: "b", section: "Verify" },
    ]);
  });

  it("keeps last synced items visible while reconnecting and distinguishes no-access (M2)", async () => {
    const checklist = seedChecklist();
    await using reconnectingScreen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={{
            capabilityKnown: true,
            supported: true,
            loading: false,
            failed: false,
            reconnecting: true,
            noAccess: false,
            canEdit: false,
            checklist,
            summary: summarizeThreadChecklist(checklist),
          }}
          callbacks={{
            onAddItem: async () => true,
            onUpdateItem: async () => true,
            onRemoveItem: async () => true,
            onReorderItems: async () => true,
            onSetTitle: async () => true,
            onClear: async () => true,
          }}
        />
      </div>,
    );
    await expect
      .element(reconnectingScreen.getByText("Reconnecting… Showing last synced checklist."))
      .toBeVisible();
    await expect.element(reconnectingScreen.getByText("Run database migrations")).toBeVisible();
    expect(reconnectingScreen.container.textContent).not.toContain("No checklist items yet");

    await using noAccessScreen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={{
            capabilityKnown: true,
            supported: true,
            loading: false,
            failed: false,
            reconnecting: false,
            noAccess: true,
            canEdit: false,
            checklist: null,
            summary: summarizeThreadChecklist(null),
          }}
          callbacks={{
            onAddItem: async () => true,
            onUpdateItem: async () => true,
            onRemoveItem: async () => true,
            onReorderItems: async () => true,
            onSetTitle: async () => true,
            onClear: async () => true,
          }}
        />
      </div>,
    );
    await expect.element(noAccessScreen.getByText("No access")).toBeVisible();
  });

  it("sends only modified fields when saving an edit (M3) and keeps menu-triggered rename open (M4)", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const checklist = seedChecklist();
    await using screen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={{
            capabilityKnown: true,
            supported: true,
            loading: false,
            failed: false,
            reconnecting: false,
            noAccess: false,
            canEdit: true,
            checklist,
            summary: summarizeThreadChecklist(checklist),
          }}
          callbacks={{
            onAddItem: async () => true,
            onUpdateItem,
            onRemoveItem: async () => true,
            onReorderItems: async () => true,
            onSetTitle: async () => true,
            onClear: async () => true,
          }}
        />
      </div>,
    );

    // Edit only the text of item-2; status/section/note must NOT be sent.
    const editButtons = screen.getByRole("button", { name: "Edit item" }).all();
    await editButtons[1]!.click();
    const textInput = screen.getByRole("textbox", { name: "Item text" });
    await userEvent.fill(textInput, "Wait for Linux CI build");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).toHaveBeenCalledWith({
      itemId: "item-2",
      text: "Wait for Linux CI build",
    });

    // Menu-triggered Rename keeps the title input open instead of blurring away immediately.
    await screen.getByRole("button", { name: "Checklist actions" }).click();
    await screen.getByRole("menuitem", { name: "Rename checklist" }).click();
    await expect.element(screen.getByRole("textbox", { name: "Checklist title" })).toBeVisible();
  });
});
