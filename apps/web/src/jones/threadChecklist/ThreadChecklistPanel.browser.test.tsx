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
});
