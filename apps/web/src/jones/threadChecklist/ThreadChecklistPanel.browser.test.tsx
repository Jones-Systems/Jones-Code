import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  summarizeThreadChecklists,
  type ThreadChecklist,
  type ThreadChecklistItem,
} from "@t3tools/contracts/jones/threadChecklist";
import {
  applyThreadChecklistItemChange,
  settleListedThreadChecklistOrder,
} from "@t3tools/contracts/jones/threadChecklistOrdering";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveMessagesTimelineRows } from "../../components/chat/MessagesTimeline.logic";
import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import type { ThreadChecklistViewState } from "./atoms";
import { threadChecklistCardFromToolItem, threadChecklistCardsEqual } from "./chatCardEntry";
import { type ThreadChecklistCallbacks, useThreadChecklistCallbacks } from "./checklistParts";
import { ThreadChecklistChatCardView } from "./ThreadChecklistChatCard";
import { ThreadChecklistPanelView } from "./ThreadChecklistPanel";
import { ThreadDetailsChecklistControlView } from "./ThreadDetailsChecklistControl";

const now = IsoDateTime.make("2026-12-14T19:00:00.000Z");
const threadId = ThreadId.make("thread-browser-1");

const makeItem = (
  id: string,
  text: string,
  status: ThreadChecklistItem["status"],
  section: string | null,
  position: number,
  note: string | null = null,
): ThreadChecklistItem => ({
  id,
  text,
  status,
  section,
  note,
  position,
  createdAt: now,
  updatedAt: now,
  completedAt: status === "done" ? now : null,
  restorePlacement: null,
});

const makeChecklist = (
  checklistId: string,
  title: string,
  items: ReadonlyArray<ThreadChecklistItem>,
): ThreadChecklist => ({
  threadId,
  checklistId,
  title,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  items,
});

const seedChecklist = (): ThreadChecklist =>
  makeChecklist("default", "Ship checklist", [
    makeItem("item-1", "Run database migrations", "done", "Backend", 0),
    makeItem("item-2", "Wait for CI build", "waiting", "Verification", 1, "Linux check running"),
    makeItem(
      "item-3",
      "Verify browser screenshots",
      "blocked",
      "Verification",
      2,
      "Needs updated fixture",
    ),
  ]);

const orderedSeed = (): ThreadChecklist =>
  makeChecklist("default", "Release", [
    makeItem("a", "Alpha", "open", "Work", 0),
    makeItem("b", "Bravo", "open", "Work", 1),
    makeItem("c", "Charlie", "open", "Work", 2),
    makeItem("d", "Delta", "open", "Work", 3),
  ]);

const viewState = (
  checklists: ReadonlyArray<ThreadChecklist>,
  overrides: Partial<ThreadChecklistViewState> = {},
): ThreadChecklistViewState => ({
  capabilityKnown: true,
  supported: true,
  multipleSupported: true,
  enhancedSupported: true,
  subtasksSupported: false,
  hasLiveSnapshot: true,
  loading: false,
  failed: false,
  reconnecting: false,
  noAccess: false,
  canEdit: true,
  checklists,
  summary: summarizeThreadChecklists(checklists),
  ...overrides,
});

const noopCallbacks = (
  overrides: Partial<ThreadChecklistCallbacks> = {},
): ThreadChecklistCallbacks => ({
  onAddItem: async () => true,
  onUpdateItem: async () => true,
  onRemoveItem: async () => true,
  onReorderItems: async () => true,
  onSetTitle: async () => true,
  onClear: async () => true,
  onCreateChecklist: async () => null,
  ...overrides,
});

/** In-memory stand-in for the server, using the same ordering rules it applies. */
function useFakeChecklistServer(initial: ReadonlyArray<ThreadChecklist>) {
  const [checklists, setChecklists] = useState<ReadonlyArray<ThreadChecklist>>(initial);

  const updateChecklist = (
    checklistId: string | null,
    update: (checklist: ThreadChecklist) => ThreadChecklist,
    createTitle = "Checklist",
  ) =>
    setChecklists((current) => {
      const target =
        checklistId === null
          ? current[0]
          : current.find((entry) => entry.checklistId === checklistId);
      if (target === undefined) {
        return [...current, update(makeChecklist(checklistId ?? "default", createTitle, []))];
      }
      return current.map((entry) =>
        entry.checklistId === target.checklistId
          ? { ...update(entry), revision: entry.revision + 1 }
          : entry,
      );
    });

  const positioned = (items: ReadonlyArray<ThreadChecklistItem>) =>
    items.map((item, position) => ({ ...item, position }));

  const callbacks: ThreadChecklistCallbacks = {
    onAddItem: async ({ checklistId, ...input }) => {
      updateChecklist(checklistId, (checklist) => {
        const item = makeItem(
          input.id ?? `new-${checklist.items.length + 1}`,
          input.text,
          input.status,
          input.section ?? null,
          checklist.items.length,
          input.note ?? null,
        );
        const next = [...checklist.items];
        next.splice(input.position ?? next.length, 0, {
          ...item,
          parentId: input.parentId ?? null,
          details: input.details ?? null,
        });
        const previous = new Map(checklist.items.map((entry) => [entry.id, entry] as const));
        return {
          ...checklist,
          items: positioned(settleListedThreadChecklistOrder(next, previous)),
        };
      });
      return true;
    },
    onUpdateItem: async ({ checklistId, itemId, ...patch }) => {
      updateChecklist(checklistId, (checklist) => {
        const item = checklist.items.find((entry) => entry.id === itemId);
        if (item === undefined) return checklist;
        const next = applyThreadChecklistItemChange(checklist.items, {
          ...item,
          ...patch,
          updatedAt: IsoDateTime.make(`2026-12-14T19:00:0${checklist.revision % 10}.000Z`),
        });
        return { ...checklist, items: positioned(next) };
      });
      return true;
    },
    onRemoveItem: async ({ checklistId, itemId }) => {
      updateChecklist(checklistId, (checklist) => ({
        ...checklist,
        items: positioned(
          checklist.items.filter((item) => item.id !== itemId && item.parentId !== itemId),
        ),
      }));
      return true;
    },
    onReorderItems: async ({ checklistId, order }) => {
      updateChecklist(checklistId, (checklist) => {
        const byId = new Map(checklist.items.map((item) => [item.id, item] as const));
        const next = order.flatMap((entry) => {
          const item = byId.get(entry.itemId);
          return item ? [{ ...item, section: entry.section }] : [];
        });
        return { ...checklist, items: positioned(settleListedThreadChecklistOrder(next, byId)) };
      });
      return true;
    },
    onSetTitle: async ({ checklistId, title }) => {
      updateChecklist(checklistId, (checklist) => ({ ...checklist, title }), title);
      return true;
    },
    onClear: async ({ checklistId }) => {
      setChecklists((current) => {
        const target = checklistId ?? current[0]?.checklistId;
        return current.filter((entry) => entry.checklistId !== target);
      });
      return true;
    },
    onCreateChecklist: async ({ title }) => {
      const checklistId = `chk_${title.toLowerCase().replace(/\W+/g, "-")}`;
      setChecklists((current) => [...current, makeChecklist(checklistId, title, [])]);
      return checklistId;
    },
  };

  return { checklists, callbacks };
}

function PanelHarness(props: {
  readonly initial: ReadonlyArray<ThreadChecklist>;
  readonly withCard?: string;
  readonly subtasks?: boolean;
  readonly onOpenInSidePanel?: (checklistId: string) => void;
}) {
  const server = useFakeChecklistServer(props.initial);
  const [selected, setSelected] = useState<string | null>(null);
  const state = viewState(server.checklists, { subtasksSupported: props.subtasks ?? false });
  return (
    <div className="flex gap-4">
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={state}
          callbacks={server.callbacks}
          selectedChecklistId={selected}
          onSelectChecklist={setSelected}
        />
      </div>
      {props.withCard !== undefined ? (
        <div className="w-[520px]" data-testid="chat-column">
          <ThreadChecklistChatCardView
            state={state}
            callbacks={server.callbacks}
            checklistId={props.withCard}
            onOpenInSidePanel={props.onOpenInSidePanel}
          />
        </div>
      ) : null}
    </div>
  );
}

const itemOrder = (root: Element, scope = '[data-testid="thread-checklist-panel"]') =>
  [...root.querySelectorAll(`${scope} [data-checklist-item-id]`)].map((element) =>
    element.getAttribute("data-checklist-item-id"),
  );

const exhibit = () =>
  makeChecklist("default", "Gallery opening", [
    makeItem("print", "Prepare the prints", "open", "Exhibition", 0),
    {
      ...makeItem("frame", "Choose frames", "waiting", "Exhibition", 1, "Waiting for samples"),
      parentId: "print",
    },
    { ...makeItem("label", "Write artwork labels", "done", "Exhibition", 2), parentId: "print" },
    makeItem("lighting", "Check the lighting", "open", "Exhibition", 3),
    makeItem("invite", "Send invitations", "done", "Guests", 4),
  ]);

describe("ThreadChecklist web components", () => {
  it("supports keyboard disclosure, subtask creation, status context and confirmed removal", async () => {
    await using screen = await render(
      <PanelHarness initial={[exhibit()]} subtasks withCard="default" />,
    );
    const panel = screen.getByTestId("thread-checklist-panel");
    const card = screen.getByTestId("thread-checklist-chat-card");
    const disclosure = panel.getByRole("button", {
      name: "Subtasks for Prepare the prints, 1 of 2 done",
    });
    await expect.element(disclosure).toBeVisible();
    (disclosure.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(itemOrder(screen.container)).toEqual(["print", "lighting", "invite"]);
    await expect.element(card.getByText("Choose frames")).toBeVisible();
    await panel.getByRole("button", { name: "Waiting 1" }).click();
    await expect.element(panel.getByText("Subtask of Prepare the prints")).toBeVisible();
    expect(itemOrder(screen.container)).toEqual(["frame"]);
    await panel.getByRole("button", { name: "All 5" }).click();
    await panel.getByRole("button", { name: "Add subtask to Prepare the prints" }).click();
    await userEvent.keyboard("Mount prints{Enter}");
    await expect.element(card.getByText("Mount prints")).toBeVisible();
    await expect.element(panel.getByText("Mount prints")).toBeVisible();
    await panel.getByRole("checkbox", { name: 'Mark "Mount prints" as done' }).click();
    await expect
      .element(card.getByRole("button", { name: "Subtasks for Prepare the prints, 2 of 3 done" }))
      .toBeVisible();
    await panel.getByRole("button", { name: "Remove item" }).first().click();
    await expect.element(panel.getByText("Remove this item and 3 subtasks?")).toBeVisible();
    await panel.getByRole("button", { name: "Remove", exact: true }).click();
    expect(itemOrder(screen.container)).toEqual(["lighting", "invite"]);
    await expect
      .element(card.getByTestId("thread-checklist-chat-card-progress"))
      .toHaveTextContent("1/2");
  });

  it("renders Thread Details checklist entry with combined progress and invokes onOpen", async () => {
    const onOpen = vi.fn();
    await using screen = await render(
      <ThreadDetailsChecklistControlView
        summary={{ total: 12, done: 3, open: 6, needsYou: 1, waiting: 1, blocked: 1 }}
        onOpen={onOpen}
      />,
    );
    const button = screen.getByTestId("thread-details-checklist-button");
    await expect.element(button).toBeVisible();
    await expect.element(button).toHaveTextContent("Checklist · 3/12");
    await button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);

    await using multiScreen = await render(
      <ThreadDetailsChecklistControlView
        summary={{ total: 5, done: 2, open: 3, needsYou: 0, waiting: 0, blocked: 0 }}
        checklistCount={3}
        onOpen={onOpen}
      />,
    );
    await expect
      .element(multiScreen.getByTestId("thread-details-checklist-button"))
      .toHaveTextContent("Checklists · 2/5");
  });

  it("supports toggling, adding, filtering, editing, and removing items in the side panel", async () => {
    await using screen = await render(<PanelHarness initial={[seedChecklist()]} />);

    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("1/3");
    await screen.getByRole("button", { name: "By section" }).click();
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

    // Filter to Blocked shows only the blocked item.
    await screen.getByRole("button", { name: /^Blocked\s/ }).click();
    await expect.element(screen.getByText("Verify browser screenshots")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Merge pull request");

    // Back to All, then edit the blocked item to clear its note and set Open.
    await screen.getByRole("button", { name: /^All\s/ }).click();
    await screen
      .getByRole("listitem")
      .filter({ hasText: "Verify browser screenshots" })
      .getByRole("button", { name: "Edit item" })
      .click();
    await screen.getByRole("button", { name: "To do", exact: true }).click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(screen.getByText("Verify browser screenshots")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Blocked");
  });

  it("partitions items by status, keeps details out of chat and restores All on an empty filter", async () => {
    const list = makeChecklist("default", "Release", [
      ...seedChecklist().items,
      makeItem("open", "Deploy", "open", "Ship", 3),
      {
        ...makeItem(
          "owner",
          "Choose plan",
          "needs_you",
          "Ship",
          4,
          "Options\n- One\r\n* Two\n• Three\nPick one",
        ),
        details: "Private breakdown\n- A\n- B",
      },
    ]);
    await using screen = await render(<PanelHarness initial={[list]} withCard="default" />);
    const panel = screen.getByTestId("thread-checklist-panel");
    const card = screen.getByTestId("thread-checklist-chat-card");
    const filters = panel.getByRole("group", { name: "Filter checklist" });
    const order = ["owner", "item-3", "open", "item-2", "item-1"];
    expect(itemOrder(screen.container)).toEqual(order);
    expect(itemOrder(screen.container, '[data-testid="thread-checklist-chat-card"]')).toEqual(
      order,
    );
    await expect
      .element(panel.getByRole("button", { name: "By status" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(
      filters
        .getByRole("button")
        .all()
        .map((button) => button.element().textContent),
    ).toEqual(["All 5", "Needs you 1", "Blocked 1", "To do 1", "Waiting 1", "Done 1"]);
    expect(panel.getByRole("button", { name: "Drag to reorder" }).all()).toHaveLength(0);
    for (const surface of [card, panel]) {
      expect(
        [...surface.element().querySelectorAll('[data-checklist-item-id="owner"] ul > li')].map(
          (li) => li.textContent,
        ),
      ).toEqual(["One", "Two", "Three"]);
      expect(surface.element().textContent).toContain("Pick one");
      expect(surface.element().textContent).not.toContain("Private breakdown");
    }
    await panel.getByRole("button", { name: "Details", exact: true }).click();
    await expect.element(panel.getByText("Private breakdown")).toBeVisible();
    expect(
      panel.element().querySelectorAll('[data-checklist-item-id="owner"] ul > li'),
    ).toHaveLength(5);
    expect(card.element().textContent).not.toContain("Private breakdown");
    await panel.getByRole("button", { name: "Hide", exact: true }).click();
    expect(panel.element().textContent).not.toContain("Private breakdown");
    for (const [index, name] of ["Needs you", "Blocked", "To do", "Waiting", "Done"].entries()) {
      await filters.getByRole("button", { name: name + " 1" }).click();
      expect(itemOrder(screen.container)).toEqual([order[index]]);
    }
    await filters.getByRole("button", { name: "Needs you 1" }).click();
    await panel.getByRole("checkbox", { name: 'Mark "Choose plan" as done' }).click();
    await expect
      .element(filters.getByRole("button", { name: "All 5" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(filters.element().textContent).not.toContain("Needs you");
    await panel.getByRole("button", { name: "By section" }).click();
    expect(itemOrder(screen.container)).toEqual(["item-1", "item-2", "item-3", "open", "owner"]);
    expect(panel.getByRole("button", { name: "Drag to reorder" }).all()).toHaveLength(5);
  });

  it("adds, edits and clears details and switches an owner request back to To do", async () => {
    await using screen = await render(<PanelHarness initial={[orderedSeed()]} />);
    await userEvent.fill(screen.getByTestId("thread-checklist-add-input"), "Sign off");
    await screen.getByRole("button", { name: "Section, status, and note options" }).click();
    await screen.getByRole("button", { name: "Needs you", exact: true }).click();
    await userEvent.fill(screen.getByRole("textbox", { name: "Details" }), "- Plan A\n- Plan B");
    await screen.getByTestId("thread-checklist-add-submit").click();
    await screen.getByRole("button", { name: "Hide item options" }).click();
    await screen.getByRole("button", { name: "Details", exact: true }).click();
    await expect.element(screen.getByText("Plan A")).toBeVisible();
    await screen.getByRole("button", { name: "Edit item" }).first().click();
    const field = screen.getByRole("textbox", { name: "Details" });
    await expect.element(field).toHaveValue("- Plan A\n- Plan B");
    await userEvent.fill(field, "");
    await screen.getByRole("button", { name: "To do", exact: true }).click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => itemOrder(screen.container)).toEqual(["a", "b", "c", "d", "new-5"]);
    expect(screen.getByRole("button", { name: "Details", exact: true }).all()).toHaveLength(0);
  });

  it("isolates edits when a chat card selects another checklist with the same item ID", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const lists = ["First", "Second"].map((name) =>
      makeChecklist(name, name, [
        { ...makeItem("shared", name, "open", null, 0), details: name + " details" },
      ]),
    );
    const panel = (selectedChecklistId: string) => (
      <ThreadChecklistPanelView
        state={viewState(lists)}
        callbacks={noopCallbacks({ onUpdateItem })}
        selectedChecklistId={selectedChecklistId}
        onSelectChecklist={() => {}}
      />
    );
    await using screen = await render(panel("First"));
    const edit = screen.getByRole("button", { name: "Edit item" });
    const details = screen.getByRole("textbox", { name: "Details" });
    await edit.click();
    await userEvent.fill(details, "First draft");
    await screen.rerender(panel("Second"));
    expect(details.all()).toHaveLength(0);
    await edit.click();
    await expect.element(details).toHaveValue("Second details");
    await userEvent.fill(details, "Second draft");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).toHaveBeenCalledExactlyOnceWith({
      checklistId: "Second",
      itemId: "shared",
      details: "Second draft",
    });
  });

  it("keeps the draft and original baseline when a live update moves an edit between status groups", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const panel = (item: ThreadChecklistItem) => (
      <ThreadChecklistPanelView
        state={viewState([
          makeChecklist("qa", "QA", [item, makeItem("b", "Next", "open", null, 1)]),
        ])}
        callbacks={noopCallbacks({ onUpdateItem })}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />
    );
    const item = { ...makeItem("a", "Review", "open", null, 0), details: "Initial" };
    await using screen = await render(panel(item));
    await screen.getByRole("button", { name: "To do 2" }).click();
    await screen.getByRole("button", { name: "Edit item" }).first().click();
    const details = screen.getByRole("textbox", { name: "Details" });
    await userEvent.fill(details, "Local draft");
    await screen.rerender(panel({ ...item, status: "waiting", note: "Agent update" }));
    await expect.element(details).toHaveValue("Local draft");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).toHaveBeenCalledExactlyOnceWith({
      checklistId: "qa",
      itemId: "a",
      details: "Local draft",
    });
  });

  it("preserves an unsaved edit while read access recovers on reconnect", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const item = makeItem("a", "Review", "open", null, 0);
    const panel = (state: ThreadChecklistViewState) => (
      <ThreadChecklistPanelView
        state={state}
        callbacks={noopCallbacks({ onUpdateItem })}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />
    );
    await using screen = await render(panel(viewState([makeChecklist("qa", "QA", [item])])));
    await screen.getByRole("button", { name: "Edit item" }).click();
    const details = screen.getByRole("textbox", { name: "Details" });
    await userEvent.fill(details, "Unsaved details");

    await screen.rerender(
      panel(viewState([], { hasLiveSnapshot: false, noAccess: true, canEdit: false })),
    );
    await expect.element(screen.getByText("No access")).toBeVisible();
    expect(details.all()).toHaveLength(0);
    await screen.rerender(panel(viewState([makeChecklist("qa", "QA", [{ ...item }])])));
    await expect.element(details).toHaveValue("Unsaved details");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).toHaveBeenCalledExactlyOnceWith({
      checklistId: "qa",
      itemId: "a",
      details: "Unsaved details",
    });
  });

  it("discards a deleted item's draft even when its ID is reused between snapshots", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const panel = (...items: ThreadChecklistItem[]) => (
      <ThreadChecklistPanelView
        state={viewState([makeChecklist("qa", "QA", items)])}
        callbacks={noopCallbacks({ onUpdateItem })}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />
    );
    const item = makeItem("a", "Review", "open", null, 0);
    await using screen = await render(panel(item));
    const edit = screen.getByRole("button", { name: "Edit item" });
    const details = screen.getByRole("textbox", { name: "Details" });
    await edit.click();
    await userEvent.fill(details, "Deleted draft");
    await screen.rerender(panel());
    await screen.rerender(panel({ ...item, text: "Recreated" }));
    expect(details.all()).toHaveLength(0);

    await edit.click();
    await userEvent.fill(details, "Another draft");
    const replacement = {
      ...item,
      createdAt: IsoDateTime.make("2026-12-14T19:01:00.000Z"),
      details: "Replacement details",
    };
    await screen.rerender(panel(replacement));
    expect(details.all()).toHaveLength(0);
    await edit.click();
    await expect.element(details).toHaveValue("Replacement details");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).not.toHaveBeenCalled();
  });

  it("blocks partial saves of existing edits after capability loss and retains the draft", async () => {
    const onUpdateItem = vi.fn(async () => true);
    const list = makeChecklist("qa", "QA", [
      { ...makeItem("a", "Review", "open", null, 0), details: "Initial" },
    ]);
    const panel = (enhancedSupported: boolean, loading = false) => (
      <ThreadChecklistPanelView
        state={viewState(loading ? [] : [list], {
          enhancedSupported,
          loading,
          hasLiveSnapshot: !loading,
        })}
        callbacks={noopCallbacks({ onUpdateItem })}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />
    );
    await using screen = await render(panel(true));
    await screen.getByRole("button", { name: "Edit item" }).click();
    const save = screen.getByRole("button", { name: "Save", exact: true });
    const details = screen.getByRole("textbox", { name: "Details" });
    const alert = screen.getByRole("alert");
    await userEvent.fill(screen.getByRole("textbox", { name: "Item text" }), "Edited");
    await screen.getByRole("button", { name: "Needs you", exact: true }).click();
    // Changing capability switches subscription keys before the first new snapshot arrives.
    await screen.rerender(panel(false, true));
    await screen.rerender(panel(false));
    expect(save.all()).toHaveLength(1);
    await expect.element(save).toBeDisabled();
    await expect
      .element(alert)
      .toHaveTextContent(
        "This server doesn’t support Needs you. Reconnect or choose another status.",
      );
    save.element().closest("form")!.requestSubmit();
    expect(onUpdateItem).not.toHaveBeenCalled();
    await screen.rerender(panel(true));
    await expect
      .element(screen.getByRole("button", { name: "Needs you", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.fill(details, "");
    await screen.getByRole("button", { name: "To do", exact: true }).click();
    await screen.rerender(panel(false));
    await expect.element(save).toBeDisabled();
    await expect
      .element(alert)
      .toHaveTextContent(
        "This server doesn’t support Details. Reconnect or undo your changes to Details.",
      );
    await expect.element(details).toHaveValue("");
    save.element().closest("form")!.requestSubmit();
    expect(onUpdateItem).not.toHaveBeenCalled();
    await screen.rerender(panel(true));
    await save.click();
    expect(onUpdateItem).toHaveBeenCalledExactlyOnceWith({
      checklistId: "qa",
      itemId: "a",
      text: "Edited",
      details: null,
    });
  });

  it("blocks a pending addition after capability loss until restored or explicitly simplified", async () => {
    const onAddItem = vi.fn(async () => true);
    const panel = (enhancedSupported: boolean) => (
      <ThreadChecklistPanelView
        state={viewState([], { enhancedSupported })}
        callbacks={noopCallbacks({ onAddItem })}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />
    );
    await using screen = await render(panel(true));
    const text = screen.getByTestId("thread-checklist-add-input");
    const submit = screen.getByTestId("thread-checklist-add-submit");
    const details = screen.getByRole("textbox", { name: "Details" });
    await userEvent.fill(text, "Decide");
    await screen.getByRole("button", { name: "Section, status, and note options" }).click();
    await screen.getByRole("button", { name: "Needs you", exact: true }).click();
    await screen.rerender(panel(false));
    await expect.element(submit).toBeDisabled();
    submit.element().closest("form")!.requestSubmit();
    expect(onAddItem).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "This server doesn’t support Needs you. Reconnect or choose another status in item options.",
      );
    await screen.rerender(panel(true));
    await expect
      .element(screen.getByRole("button", { name: "Needs you", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.fill(details, "Plan B");
    await screen.rerender(panel(false));
    await screen.getByRole("button", { name: "To do", exact: true }).click();
    await expect.element(submit).toBeDisabled();
    await expect.element(details).toHaveValue("Plan B");
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "This server doesn’t support Details. Reconnect or clear Details in item options.",
      );
    expect(onAddItem).not.toHaveBeenCalled();
    await userEvent.fill(details, "");
    await submit.click();
    expect(onAddItem).toHaveBeenCalledExactlyOnceWith({
      checklistId: null,
      text: "Decide",
      status: "open",
    });
  });

  it("preserves every line of pasted bullets with mixed line separators", async () => {
    const note = "- Alpha\r- Bravo\u2028* Charlie\u2029• Delta\r\nPlain\rEnd";
    const list = makeChecklist("default", "Notes", [makeItem("a", "Read", "open", null, 0, note)]);
    await using screen = await render(<PanelHarness initial={[list]} />);
    const row = screen.container.querySelector("[data-checklist-item-id]")!;
    expect(Array.from(row.querySelectorAll("ul > li"), (line) => line.textContent)).toEqual([
      "Alpha",
      "Bravo",
      "Charlie",
      "Delta",
    ]);
    expect(row.querySelector("p")?.textContent).toBe("Plain\nEnd");
  });

  it("retains grouping, bullets and completed disclosure with older servers while hiding unsupported inputs", async () => {
    const list = makeChecklist(
      "default",
      "Legacy",
      Array.from({ length: 6 }, (_, i) =>
        makeItem(String(i), "Step " + i, "done", "Tasks", i, i === 0 ? "- First\n- Next" : null),
      ),
    );
    await using screen = await render(
      <ThreadChecklistPanelView
        state={viewState([list], { enhancedSupported: false, multipleSupported: false })}
        callbacks={noopCallbacks()}
        selectedChecklistId={null}
        onSelectChecklist={() => {}}
      />,
    );
    expect(screen.container.querySelector('[aria-label^="Add subtask"]')).toBeNull();
    expect(itemOrder(screen.container)).toEqual(["0", "1", "2"]);
    expect(screen.container.querySelectorAll("[data-checklist-item-id] ul > li")).toHaveLength(2);
    await screen.getByRole("button", { name: "Show 3 more completed items" }).click();
    expect(itemOrder(screen.container)).toHaveLength(6);
    await screen
      .getByRole("group", { name: "Filter checklist" })
      .getByRole("button", { name: "Done 6" })
      .click();
    expect(itemOrder(screen.container)).toHaveLength(6);
    await screen.getByRole("button", { name: "By section" }).click();
    await expect.element(screen.getByText("Tasks")).toBeVisible();
    await screen.getByRole("button", { name: "Edit item" }).first().click();
    expect(screen.getByRole("textbox", { name: "Details" }).all()).toHaveLength(0);
    expect(screen.container.textContent).not.toContain("Needs you");
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    await screen.getByRole("button", { name: "Section, status, and note options" }).click();
    expect(screen.getByRole("textbox", { name: "Details" }).all()).toHaveLength(0);
    expect(screen.container.textContent).not.toContain("Needs you");
  });

  it("renders checked boxes as a neutral Soft Surface instead of a green fill", async () => {
    await using screen = await render(<PanelHarness initial={[seedChecklist()]} />);
    const checked = screen.getByRole("checkbox", {
      name: 'Mark "Run database migrations" as open',
    });
    await expect.element(checked).toHaveAttribute("aria-checked", "true");
    await expect.element(checked).toHaveClass("bg-secondary");
    await expect.element(checked).toHaveClass("text-foreground");
    expect(checked.element().className).not.toMatch(/\bbg-success\b/);
    expect(checked.element().className).not.toMatch(/\bborder-success\b/);
    expect(checked.element().querySelector("svg")).not.toBeNull();
    await expect.element(screen.getByText("Run database migrations")).toHaveClass("line-through");
  });

  it("moves checked items to the bottom of their section and restores them when unchecked", async () => {
    await using screen = await render(<PanelHarness initial={[orderedSeed()]} />);
    const root = screen.container;
    expect(itemOrder(root)).toEqual(["a", "b", "c", "d"]);

    await screen.getByRole("checkbox", { name: 'Mark "Bravo" as done' }).click();
    await expect.poll(() => itemOrder(root)).toEqual(["a", "c", "d", "b"]);
    await expect.element(screen.getByText("Bravo")).toHaveClass("line-through");

    await screen.getByRole("checkbox", { name: 'Mark "Alpha" as done' }).click();
    await expect.poll(() => itemOrder(root)).toEqual(["c", "d", "b", "a"]);

    // Reopening in any order rebuilds the original placement.
    await screen.getByRole("checkbox", { name: 'Mark "Bravo" as open' }).click();
    await expect.poll(() => itemOrder(root)).toEqual(["b", "c", "d", "a"]);
    await screen.getByRole("checkbox", { name: 'Mark "Alpha" as open' }).click();
    await expect.poll(() => itemOrder(root)).toEqual(["a", "b", "c", "d"]);
  });

  it("moves a completed item out of To do immediately and makes it available under Done", async () => {
    await using screen = await render(<PanelHarness initial={[orderedSeed()]} />);
    await screen
      .getByRole("group", { name: "Filter checklist" })
      .getByRole("button", { name: /^To do\s/ })
      .click();
    await screen.getByRole("checkbox", { name: 'Mark "Charlie" as done' }).click();
    await expect.poll(() => itemOrder(screen.container)).toEqual(["a", "b", "d"]);

    await screen
      .getByRole("group", { name: "Filter checklist" })
      .getByRole("button", { name: /^Done\s/ })
      .click();
    expect(itemOrder(screen.container)).toEqual(["c"]);
    await expect.element(screen.getByText("Charlie")).toHaveClass("line-through");
    await screen
      .getByRole("group", { name: "Filter checklist" })
      .getByRole("button", { name: /^To do\s/ })
      .click();
    expect(itemOrder(screen.container)).toEqual(["a", "b", "d"]);
  });

  it("keeps done items below unfinished ones when moving with the keyboard controls", async () => {
    const onReorderItems = vi.fn(async () => true);
    const checklist = makeChecklist("default", "Interleaved", [
      makeItem("a", "Backend A", "open", "Backend", 0),
      makeItem("b", "Verify B", "open", "Verify", 1),
      makeItem("c", "Backend C", "open", "Backend", 2),
      makeItem("x", "Backend X", "done", "Backend", 3),
    ]);
    await using screen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={viewState([checklist])}
          callbacks={noopCallbacks({ onReorderItems })}
          selectedChecklistId={null}
          onSelectChecklist={() => {}}
        />
      </div>,
    );

    await screen.getByRole("button", { name: "By section" }).click();
    // Visual order is Backend A, Backend C, Backend X (done), Verify B.
    const editButtons = screen.getByRole("button", { name: "Edit item" }).all();
    await editButtons[1]!.click();
    await screen.getByRole("button", { name: "Move item up" }).click();
    expect(onReorderItems).toHaveBeenLastCalledWith({
      checklistId: "default",
      order: [
        { itemId: "c", section: "Backend" },
        { itemId: "a", section: "Backend" },
        { itemId: "x", section: "Backend" },
        { itemId: "b", section: "Verify" },
      ],
    });

    // Moving the last unfinished Backend item down skips the done item into the next section.
    await screen.getByRole("button", { name: "Move item down" }).click();
    expect(onReorderItems).toHaveBeenLastCalledWith({
      checklistId: "default",
      order: [
        { itemId: "a", section: "Backend" },
        { itemId: "x", section: "Backend" },
        { itemId: "c", section: "Verify" },
        { itemId: "b", section: "Verify" },
      ],
    });
  });

  it("creates, switches between, renames, and deletes multiple checklists", async () => {
    await using screen = await render(
      <PanelHarness
        initial={[
          seedChecklist(),
          makeChecklist("qa", "QA pass", [makeItem("q1", "Smoke test", "open", null, 0)]),
        ]}
      />,
    );

    const switcher = screen.getByTestId("thread-checklist-switcher");
    await expect.element(switcher).toBeVisible();
    await expect
      .element(screen.getByTestId("thread-checklist-title"))
      .toHaveTextContent("Ship checklist");

    await switcher.getByRole("tab", { name: /QA pass/ }).click();
    await expect.element(screen.getByTestId("thread-checklist-title")).toHaveTextContent("QA pass");
    await expect.element(screen.getByText("Smoke test")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Run database migrations");

    // Items added while a checklist is selected land in that checklist.
    await userEvent.fill(screen.getByTestId("thread-checklist-add-input"), "Exploratory pass");
    await screen.getByTestId("thread-checklist-add-submit").click();
    await expect.element(screen.getByText("Exploratory pass")).toBeVisible();
    await expect
      .poll(() => switcher.getByRole("tab", { name: /QA pass/ }).element().textContent)
      .toBe("QA pass0/2");

    // Create a third checklist; it becomes selected.
    await screen.getByTestId("thread-checklist-new").click();
    await userEvent.fill(screen.getByTestId("thread-checklist-new-title"), "Launch comms");
    await screen.getByRole("button", { name: "Create", exact: true }).click();
    await expect
      .element(screen.getByTestId("thread-checklist-title"))
      .toHaveTextContent("Launch comms");
    await expect.element(screen.getByText("No checklist items yet")).toBeVisible();

    // Rename it through the title button.
    await screen.getByTestId("thread-checklist-title").click();
    const titleInput = screen.getByRole("textbox", { name: "Checklist title" });
    await userEvent.fill(titleInput, "Launch announcements");
    await userEvent.keyboard("{Enter}");
    await expect.element(switcher.getByRole("tab", { name: /Launch announcements/ })).toBeVisible();

    // Delete it; the panel falls back to the primary checklist.
    await screen.getByRole("button", { name: "Checklist actions" }).click();
    await screen.getByRole("menuitem", { name: "Delete checklist" }).click();
    await screen.getByRole("button", { name: "Delete", exact: true }).click();
    await expect
      .element(screen.getByTestId("thread-checklist-title"))
      .toHaveTextContent("Ship checklist");
    expect(screen.container.textContent).not.toContain("Launch announcements");
  });

  it("shows a live chat checklist card that stays in sync with the side panel", async () => {
    const onOpenInSidePanel = vi.fn();
    await using screen = await render(
      <PanelHarness
        initial={[
          orderedSeed(),
          makeChecklist("qa", "QA pass", [makeItem("q1", "Smoke test", "open", null, 0)]),
        ]}
        withCard="default"
        onOpenInSidePanel={onOpenInSidePanel}
      />,
    );
    const card = screen.getByTestId("thread-checklist-chat-card");
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("Release").first()).toBeVisible();

    // Checking an item in the chat card updates the side panel and moves it down in both.
    await card.getByRole("checkbox", { name: 'Mark "Alpha" as done' }).click();
    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("1/4");
    await expect
      .element(screen.getByTestId("thread-checklist-chat-card-progress"))
      .toHaveTextContent("1/4");
    await expect
      .poll(() => itemOrder(screen.container, '[data-testid="thread-checklist-chat-card"]'))
      .toEqual(["b", "c", "d", "a"]);
    await expect.poll(() => itemOrder(screen.container)).toEqual(["b", "c", "d", "a"]);
    const cardCheckbox = card.getByRole("checkbox", { name: 'Mark "Alpha" as open' });
    await expect.element(cardCheckbox).toHaveClass("bg-secondary");

    // Unchecking in the side panel restores the item in the card too.
    await screen
      .getByTestId("thread-checklist-panel")
      .getByRole("checkbox", { name: 'Mark "Alpha" as open' })
      .click();
    await expect
      .poll(() => itemOrder(screen.container, '[data-testid="thread-checklist-chat-card"]'))
      .toEqual(["a", "b", "c", "d"]);

    // Adding from the card lands in the card's checklist.
    await userEvent.fill(card.getByTestId("thread-checklist-chat-card-add-input"), "Echo");
    await userEvent.keyboard("{Enter}");
    await expect.element(card.getByText("Echo")).toBeVisible();
    await expect.element(screen.getByTestId("thread-checklist-progress")).toHaveTextContent("0/5");

    // The card can switch lists inline and opens the side panel on the shown checklist.
    await card.getByRole("tab", { name: /QA pass/ }).click();
    await expect.element(card.getByText("Smoke test")).toBeVisible();
    await card.getByTestId("thread-checklist-chat-card-open").click();
    expect(onOpenInSidePanel).toHaveBeenCalledWith("qa");
  });

  it.each([
    { place: "thread-checklist-panel", input: "thread-checklist-add-input" },
    { place: "thread-checklist-chat-card", input: "thread-checklist-chat-card-add-input" },
  ])("keeps the next item typed in $place while one is being added", async ({ place, input }) => {
    const answers: Array<(ok: boolean) => void> = [];
    const onAddItem = vi.fn<ThreadChecklistCallbacks["onAddItem"]>(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    const state = viewState([orderedSeed()]);
    const callbacks = noopCallbacks({ onAddItem });
    await using screen = await render(
      <div>
        <ThreadChecklistPanelView
          state={state}
          callbacks={callbacks}
          selectedChecklistId={null}
          onSelectChecklist={() => undefined}
        />
        <ThreadChecklistChatCardView state={state} callbacks={callbacks} checklistId="default" />
      </div>,
    );
    const field = screen.getByTestId(input);
    const add = screen.getByTestId(place).getByRole("button", { name: "Add", exact: true });
    await userEvent.fill(field, "Echo");
    await add.click();
    await vi.waitFor(() => expect(answers).toHaveLength(1));

    await userEvent.fill(field, "Foxtrot");
    answers[0]!(true);
    await expect.element(add).toBeEnabled();
    await expect.element(field).toHaveValue("Foxtrot");

    // A field left alone still empties once its item is added.
    await add.click();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!(true);
    await expect.element(field).toHaveValue("");
    expect(onAddItem.mock.calls.map(([item]) => item.text)).toEqual(["Echo", "Foxtrot"]);
  });

  it("keeps urgent items ahead of the card cutoff and previews only short notes", async () => {
    const items = Array.from({ length: 13 }, (_, i) =>
      makeItem(String(i), "Task " + i, "open", null, i),
    );
    const owner = makeItem(
      "choose",
      "Decide",
      "needs_you",
      null,
      13,
      "- One\n- Two\n- Three\n- Four\n- Five\n- Six",
    );
    const list = makeChecklist("default", "Release", [...items, owner]);
    await using screen = await render(
      <ThreadChecklistChatCardView
        state={viewState([list])}
        callbacks={noopCallbacks()}
        checklistId="default"
      />,
    );
    expect(itemOrder(screen.container, "section")[0]).toBe("choose");
    expect(itemOrder(screen.container, "section")).toHaveLength(12);
    expect(screen.container.textContent).not.toContain("Six");
    await screen.getByRole("button", { name: "Show full note" }).click();
    await expect.element(screen.getByText("Six")).toBeVisible();
    await screen.getByRole("button", { name: "Show 2 more" }).click();
    expect(itemOrder(screen.container, "section")).toHaveLength(14);
    await screen.getByRole("button", { name: "Show fewer" }).click();
    const nested = makeChecklist("default", "Release", [
      owner,
      ...items.map((item) => ({ ...item, parentId: owner.id })),
    ]);
    await screen.rerender(
      <ThreadChecklistChatCardView
        state={viewState([nested], { subtasksSupported: true })}
        callbacks={noopCallbacks()}
        checklistId="default"
      />,
    );
    expect(itemOrder(screen.container, "section")).toHaveLength(12);
    await screen.getByRole("button", { name: "Subtasks for Decide, 0 of 13 done" }).click();
    expect(itemOrder(screen.container, "section")).toEqual(["choose"]);
  });

  it("explains a deleted checklist in a chat card", async () => {
    await using screen = await render(
      <ThreadChecklistChatCardView
        state={viewState([orderedSeed()])}
        callbacks={noopCallbacks()}
        checklistId="gone"
      />,
    );
    await expect.element(screen.getByText("This checklist was deleted.")).toBeVisible();
  });

  it("keeps last synced items visible while reconnecting and distinguishes no-access (M2)", async () => {
    const checklist = seedChecklist();
    await using reconnectingScreen = await render(
      <div className="h-[640px] w-[380px]">
        <ThreadChecklistPanelView
          state={viewState([checklist], {
            hasLiveSnapshot: false,
            reconnecting: true,
            canEdit: false,
          })}
          callbacks={noopCallbacks()}
          selectedChecklistId={null}
          onSelectChecklist={() => {}}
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
          state={viewState([], { hasLiveSnapshot: false, noAccess: true, canEdit: false })}
          callbacks={noopCallbacks()}
          selectedChecklistId={null}
          onSelectChecklist={() => {}}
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
          state={viewState([checklist])}
          callbacks={noopCallbacks({ onUpdateItem })}
          selectedChecklistId={null}
          onSelectChecklist={() => {}}
        />
      </div>,
    );

    // Edit only the text of item-2; status/section/note must NOT be sent.
    await screen
      .getByRole("listitem")
      .filter({ hasText: "Wait for CI build" })
      .getByRole("button", { name: "Edit item" })
      .click();
    const textInput = screen.getByRole("textbox", { name: "Item text" });
    await userEvent.fill(textInput, "Wait for Linux CI build");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(onUpdateItem).toHaveBeenCalledWith({
      checklistId: "default",
      itemId: "item-2",
      text: "Wait for Linux CI build",
    });

    // Menu-triggered Rename keeps the title input open instead of blurring away immediately.
    await screen.getByRole("button", { name: "Checklist actions" }).click();
    await screen.getByRole("menuitem", { name: "Rename checklist" }).click();
    await expect.element(screen.getByRole("textbox", { name: "Checklist title" })).toBeVisible();
  });

  it("does not take a change the reconnecting app cut off for a saved one", async () => {
    // Every request ends interrupted, as when the app replaces the connection under it.
    const registry = AtomRegistry.make({
      initialValues: [
        [
          connectionAtomRuntime.layer,
          Layer.effectContext(Effect.interrupt),
          { skipInitialRun: true },
        ],
      ],
    });
    onTestFinished(() => registry.dispose());
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("");
    onTestFinished(() => toast.mockRestore());
    const saysItCouldNot = (change: string) =>
      vi.waitFor(() =>
        expect(toast).toHaveBeenLastCalledWith({ type: "error", title: `Could not ${change}` }),
      );
    function CutOffPanel() {
      const threadRef = { environmentId: EnvironmentId.make("environment-1"), threadId };
      return (
        <ThreadChecklistPanelView
          state={viewState([orderedSeed()])}
          callbacks={useThreadChecklistCallbacks(threadRef, true, true)}
          selectedChecklistId={null}
          onSelectChecklist={() => {}}
        />
      );
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <div className="h-[640px] w-[380px]">
          <CutOffPanel />
        </div>
      </RegistryContext.Provider>,
    );

    const input = screen.getByTestId("thread-checklist-add-input");
    await userEvent.fill(input, "Call the landlord");
    await screen.getByTestId("thread-checklist-add-submit").click();
    await saysItCouldNot("add checklist item");
    await expect.element(input).toHaveValue("Call the landlord");

    const checkbox = screen.getByRole("checkbox", { name: 'Mark "Alpha" as done' });
    await checkbox.click();
    await saysItCouldNot("update checklist item");
    await expect.element(checkbox).not.toBeChecked();

    await screen
      .getByRole("listitem")
      .filter({ hasText: "Alpha" })
      .getByRole("button", { name: "Remove item" })
      .click();
    await saysItCouldNot("remove checklist item");
    // No "Removed" notice with an Undo for an item that may still be there.
    expect(toast).toHaveBeenCalledTimes(3);
  });
});

describe("thread checklist chat cards in the timeline", () => {
  const runId = RunId.make("checklist-run");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-12-19T12:00:${String(second).padStart(2, "0")}.000Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId: ThreadId.make("checklist-thread"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const visible = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  });
  const card = { threadId: "checklist-thread", checklistId: "qa" };
  const checklistCall = (
    status: OrchestrationV2TurnItem["status"],
    output?: unknown,
    toolName = "mcp__t3-code__t3_thread_checklist_update",
  ): OrchestrationV2TurnItem => ({
    ...base("checklist", 2),
    status,
    type: "dynamic_tool",
    toolName,
    input: { action: "set", showInChat: true },
    ...(output === undefined ? {} : { output }),
  });
  const resultWithCard = {
    content: [
      {
        type: "text",
        text: JSON.stringify({ threadId: card.threadId, threadChecklistCard: card }),
      },
    ],
  };
  const turn = (call: OrchestrationV2TurnItem) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...base("prompt", 0),
          type: "user_message",
          messageId: MessageId.make("prompt"),
          inputIntent: "turn_start",
          text: "Track it",
          createdBy: "user",
          creationSource: "server",
          attachments: [],
        } satisfies OrchestrationV2TurnItem,
        {
          ...base("before", 1),
          type: "command_execution",
          input: "vp test run",
        } as OrchestrationV2TurnItem,
        call,
        {
          ...base("reply", 3),
          type: "assistant_message",
          messageId: MessageId.make("reply"),
          text: "Here is the plan.",
          streaming: false,
        } satisfies OrchestrationV2TurnItem,
      ].map(visible),
      optimisticMessages: [],
    });
  const rowsFor = (entries: TimelineEntry[]) =>
    deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(4)),
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    }).map((row) => row.kind);

  it("shows a completed showInChat checklist call as a card above the reply", () => {
    const entries = turn(checklistCall("completed", resultWithCard));
    expect(entries.find((entry) => entry.kind === "thread-checklist")).toMatchObject({
      id: "checklist",
      runId,
      checklistCard: card,
    });
    expect(rowsFor(entries)).toEqual(["message", "turn-fold", "thread-checklist", "message"]);
  });

  it("shows no card for running, failed, or other tools' results", () => {
    for (const call of [
      checklistCall("running"),
      checklistCall("completed", { ...resultWithCard, isError: true }),
      checklistCall("completed", resultWithCard, "mcp__t3-code__t3_thread_read"),
      checklistCall("completed", { content: [{ type: "text", text: "{}" }] }),
    ]) {
      expect(turn(call).some((entry) => entry.kind === "thread-checklist")).toBe(false);
    }
  });

  it("reads and compares card references", () => {
    expect(
      threadChecklistCardFromToolItem({
        toolName: "mcp__t3-code__t3_thread_checklist_read",
        output: resultWithCard,
      }),
    ).toEqual(card);
    expect(
      threadChecklistCardFromToolItem({ toolName: null, output: resultWithCard }),
    ).toBeUndefined();
    expect(threadChecklistCardsEqual(card, { ...card })).toBe(true);
    expect(threadChecklistCardsEqual(card, { ...card, checklistId: "default" })).toBe(false);
  });
});
