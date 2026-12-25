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
        next.splice(input.position ?? next.length, 0, item);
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
        items: positioned(checklist.items.filter((item) => item.id !== itemId)),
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
  readonly onOpenInSidePanel?: (checklistId: string) => void;
}) {
  const server = useFakeChecklistServer(props.initial);
  const [selected, setSelected] = useState<string | null>(null);
  const state = viewState(server.checklists);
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

describe("ThreadChecklist web components", () => {
  it("renders Thread Details checklist entry with combined progress and invokes onOpen", async () => {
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

    await using multiScreen = await render(
      <ThreadDetailsChecklistControlView
        summary={{ total: 5, done: 2, open: 3, waiting: 0, blocked: 0 }}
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
    await screen
      .getByRole("listitem")
      .filter({ hasText: "Verify browser screenshots" })
      .getByRole("button", { name: "Edit item" })
      .click();
    await screen.getByRole("button", { name: "Open", exact: true }).click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(screen.getByText("Verify browser screenshots")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Blocked");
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

  it("keeps an item checked off under the To do filter visible until the filter changes", async () => {
    await using screen = await render(<PanelHarness initial={[orderedSeed()]} />);
    await screen.getByRole("button", { name: /^To do\s/ }).click();
    await screen.getByRole("checkbox", { name: 'Mark "Charlie" as done' }).click();
    await expect.element(screen.getByText("Charlie")).toHaveClass("line-through");
    await expect.poll(() => itemOrder(screen.container)).toEqual(["a", "b", "d", "c"]);

    await screen.getByRole("button", { name: /^Done\s/ }).click();
    await screen.getByRole("button", { name: /^To do\s/ }).click();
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
          state={viewState([checklist], { reconnecting: true, canEdit: false })}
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
          state={viewState([], { noAccess: true, canEdit: false })}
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
    function CutOffPanel() {
      const threadRef = { environmentId: EnvironmentId.make("environment-1"), threadId };
      return (
        <ThreadChecklistPanelView
          state={viewState([orderedSeed()])}
          callbacks={useThreadChecklistCallbacks(threadRef, true)}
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
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith({
        type: "error",
        title: "Could not add checklist item",
      }),
    );
    await expect.element(input).toHaveValue("Call the landlord");

    const checkbox = screen.getByRole("checkbox", { name: 'Mark "Alpha" as done' });
    await checkbox.click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith({
        type: "error",
        title: "Could not update checklist item",
      }),
    );
    await expect.element(checkbox).not.toBeChecked();

    await screen
      .getByRole("listitem")
      .filter({ hasText: "Alpha" })
      .getByRole("button", { name: "Remove item" })
      .click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith({
        type: "error",
        title: "Could not remove checklist item",
      }),
    );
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
