/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { deadlineStore } from "@t3tools/client-runtime/clock";
import {
  applyGuardHoldOverlay,
  createAnswerDraftStore,
  guardHoldBatchView,
  initialDestructiveSelection,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { toLiveSubscriptionState } from "@t3tools/client-runtime/jones/live-subscription";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { AttentionSidePanel } from "./AttentionSidePanel";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { useRightPanelStore, selectActiveRightPanelSurface } from "../../rightPanelStore";
import { page } from "vite-plus/test/browser";
import { useLocation } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AttentionInboxItem } from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHoldError,
  DestructiveGuardHoldId,
  type DestructiveGuardHold,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { makeThreadFixture } from "../../test-fixtures";
import { InlineDestructiveGuardHoldPanel } from "./InlineDestructiveGuardHoldPanel";
import { AttentionNotificationCoordinator } from "./AttentionNotificationCoordinator";
import { quietAllThreadShellsAtom } from "./useAttentionStack";
import { getAnswerDraftStore, getDismissedNotificationsStore } from "./attentionStores";
import "~/index.css";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../../hooks/useThreadRouteTarget"), async (original) => ({
  ...(await original()),
  useThreadRouteRef: function useRoute() {
    const search = useLocation({ select: (location) => location.searchStr });
    return search === "?thread=home" ? threadRef : search === "?thread=other" ? otherThread : null;
  },
}));
const commands = vi.hoisted(() => ({ resolve: vi.fn(), list: vi.fn() }));
const inbox = vi.hoisted(() => ({ read: vi.fn(), pending: vi.fn() }));
vi.mock(import("./attentionInbox"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAttentionInboxes: inbox.read,
  pendingHolds: inbox.pending,
}));
const toasts = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock(import("./AttentionInputBody"), () => ({
  AttentionInputBody: () => <div>Ordinary question</div>,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  createEnvironmentRpcCommand: ((_runtime: unknown, options: { label: string }) => ({
    label: options.label,
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label: string }) =>
    command.label === "web:guard-hold-resolve" ? commands.resolve : commands.list) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironment: (() => ({
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { supportsDestructiveGuardHolds: true } } },
  })) as never,
}));
vi.mock(import("../../components/ui/toast"), async (importOriginal) => ({
  ...(await importOriginal()),
  toastManager: toasts as never,
}));
vi.mock(import("../../components/ProjectFavicon"), () => ({
  ProjectFavicon: (() => <span data-testid="project-favicon" />) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadVisibleTurnItems: () => [],
  useThreadShell: ((ref: { threadId: string } | null) =>
    ref === null
      ? null
      : { projectId: "project-1", title: `Thread ${ref.threadId}`, pullRequests: [] }) as never,
  useProject: ((ref: unknown) =>
    ref === null ? null : { id: "project-1", title: "Jones" }) as never,
}));
vi.mock(import("../../state/workstreamsPersonal"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePersonalWorkstreams: (() => ({
    state: { assignmentsByThreadKey: new Map(), workstreams: [] },
  })) as never,
}));

import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { recoveringInbox } from "./attentionInbox";
import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { deriveInboxEntries, guardDraftKey } from "./attentionStack";
import {
  getGuardHoldOverlay,
  useGuardHoldHandlers,
  useGuardHoldOverlayState,
} from "./guardHoldActions";

const env = EnvironmentId.make("env-1");
const project = ProjectId.make("project-1");
const MB = 1024 * 1024;
const digest = (seed: string) => seed.repeat(64).slice(0, 64);

function makeHold(revision = 1, extraTitle?: string): DestructiveGuardHold {
  return {
    holdId: "hold-1",
    revision,
    environmentId: env,
    threadId: ThreadId.make("thread-hold"),
    status: "pending",
    createdAt: "2026-12-06T12:00:00.000Z",
    expiresAt: "2099-12-06T13:00:00.000Z",
    origin: { channel: "interactive_ui", originLabel: "MacBook", isVoice: false },
    items: [
      {
        itemId: "caches",
        effectDigest: digest("a"),
        title: extraTitle ?? "Delete build caches",
        shortExplanation: "Rebuilt on the next build.",
        reversibility: "recoverable",
        expectedRemovedBytes: 400 * MB,
      },
      {
        itemId: "worktrees",
        effectDigest: digest("b"),
        title: "Remove stale worktrees",
        shortExplanation: "Merged branches only.",
        reversibility: "irreversible",
        members: [
          { memberId: "w1", effectDigest: digest("c"), label: "feat-a", expectedRemovedBytes: MB },
          { memberId: "w2", effectDigest: digest("d"), label: "feat-b", expectedRemovedBytes: MB },
        ],
      },
      {
        itemId: "logs",
        effectDigest: digest("e"),
        title: "Truncate logs",
        shortExplanation: "Keeps the last week.",
        reversibility: "recoverable",
      },
    ],
  } as unknown as DestructiveGuardHold;
}

function inboxItem(hold: DestructiveGuardHold): AttentionInboxItem {
  return {
    environmentId: env,
    kind: "guard_hold",
    itemId: hold.holdId,
    threadId: hold.threadId,
    threadTitle: "Disk cleanup",
    projectId: project,
    createdAt: hold.createdAt,
    hold,
  };
}

/** The live wiring in small: inbox items through the overlay into the dock and its handlers. */
function Harness({ items }: { items: ReadonlyArray<AttentionInboxItem> }) {
  const destructive = useGuardHoldHandlers();
  const overlay = useGuardHoldOverlayState();
  const entries = deriveInboxEntries(items, {
    threadOf: () => undefined,
    untitled: "Untitled thread",
    acceptsGuardHolds: () => true,
    holdOf: (key, hold) => applyGuardHoldOverlay(overlay, key, hold),
    batchOf: (hold) => guardHoldBatchView(hold),
  });
  return (
    <AttentionNotificationDock
      entries={entries}
      onOpenThread={vi.fn()}
      onHide={vi.fn()}
      destructive={destructive}
    />
  );
}

const success = (value: unknown) => ({ _tag: "Success", value }) as const;
const failure = (error: unknown) => ({ _tag: "Failure", cause: Cause.fail(error) }) as const;

/** Each test starts from clean spies and an empty overlay, before it sets up its replies. */
function reset() {
  commands.resolve.mockReset();
  commands.list.mockReset();
  toasts.add.mockReset();
  inbox.read.mockReset();
  inbox.pending.mockReset();
  getAnswerDraftStore().prune(new Set());
  getGuardHoldOverlay().retain(new Set());
}

function card(screen: Screen) {
  return screen.container.querySelector('[data-slot="destructive-hold-card"]');
}

it("approves part of a hold through guardHold.resolve, then leaves the stack", async () => {
  reset();
  commands.resolve.mockResolvedValue(success(makeHold(2)));
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("checkbox", { name: "Truncate logs" }).click();
  await screen.getByRole("button", { name: "Show details for Remove stale worktrees" }).click();
  await screen.getByRole("checkbox", { name: "feat-b" }).click();
  await screen.getByRole("textbox", { name: "Note to the agent" }).fill("keep feat-b for now");
  await screen.getByRole("button", { name: "Approve 2 selected" }).click();

  await vi.waitFor(() => expect(commands.resolve).toHaveBeenCalledTimes(1));
  expect(commands.resolve).toHaveBeenCalledWith({
    environmentId: env,
    input: {
      holdId: "hold-1",
      revision: 1,
      approvedItemIds: ["caches", "worktrees"],
      approvedMemberIdsByItem: { worktrees: ["w1"] },
      skippedItemIds: ["logs"],
      note: "keep feat-b for now",
    },
  });
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("denies everything with the note", async () => {
  reset();
  commands.resolve.mockResolvedValue(success(makeHold(2)));
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("textbox", { name: "Note to the agent" }).fill("not today");
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() =>
    expect(commands.resolve).toHaveBeenCalledWith({
      environmentId: env,
      input: {
        holdId: "hold-1",
        revision: 1,
        approvedItemIds: [],
        skippedItemIds: ["caches", "worktrees", "logs"],
        note: "not today",
      },
    }),
  );
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("reloads a hold that changed since it was shown, and shows its current items", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "stale_revision" })),
  );
  commands.list.mockResolvedValue(
    success({ environmentId: env, holds: [makeHold(2, "Delete build caches and logs")] }),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Approve 3 selected" }).click();

  await vi.waitFor(() =>
    expect(commands.list).toHaveBeenCalledWith({
      environmentId: env,
      input: { threadId: "thread-hold" },
    }),
  );
  await expect
    .element(screen.getByRole("checkbox", { name: "Delete build caches and logs" }))
    .toBeVisible();
  expect(toasts.add).toHaveBeenCalledWith(
    expect.objectContaining({ type: "warning", title: "This approval request changed" }),
  );

  // The next answer names the reloaded revision.
  commands.resolve.mockResolvedValue(success(makeHold(3)));
  await screen.getByRole("button", { name: "Approve 3 selected" }).click();
  await vi.waitFor(() =>
    expect(commands.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ revision: 2 }) }),
    ),
  );
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("drops a hold that already ended elsewhere instead of leaving a broken card", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "hold_not_pending", status: "resolved" })),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() => expect(card(screen)).toBeNull());
  expect(toasts.add).toHaveBeenCalledWith(
    expect.objectContaining({ type: "info", title: "This approval request already ended" }),
  );
});

it("keeps the card for another try when the answer fails for another reason", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "resolver_not_permitted" })),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() =>
    expect(toasts.add).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })),
  );
  expect(card(screen)).not.toBeNull();
  await expect.element(screen.getByRole("button", { name: "Deny all" })).toBeEnabled();
});

it("leaves the stack when the server's inbox drops the hold", async () => {
  reset();
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  expect(card(screen)).not.toBeNull();
  await screen.rerender(<Harness items={[]} />);
  expect(card(screen)).toBeNull();
});

const threadRef = { environmentId: env, threadId: ThreadId.make("thread-hold") };
const inline = (canOperateThread = true, threadId = threadRef.threadId) => (
  <ComposerBanner.Dock>
    <ComposerBanner.Column>
      <InlineDestructiveGuardHoldPanel
        threadRef={{ ...threadRef, threadId }}
        canOperateThread={canOperateThread}
      />
    </ComposerBanner.Column>
  </ComposerBanner.Dock>
);

function setInbox(holds: DestructiveGuardHold[] | undefined, supported = true) {
  inbox.read.mockReturnValue({
    awaitedEnvironments: new Set(holds === undefined ? [env] : []),
    guardHoldEnvironments: new Set(supported ? [env] : []),
    byEnvironment:
      holds === undefined
        ? new Map()
        : new Map([[env, { environmentId: env, revision: 1, items: holds.map(inboxItem) }]]),
  });
}

it("keeps four hidden batches accessible in their thread with separate notes and selections across surfaces", async () => {
  reset();
  const holds = ["Test Server", "Laptop", "Mac mini", "VPS"].map((title, i) => ({
    ...makeHold(1, title),
    holdId: DestructiveGuardHoldId.make(`batch-${i}`),
  }));
  const hidden = getDismissedNotificationsStore();
  for (const hold of holds) hidden.dismiss(`${env}:${hold.holdId}`);
  try {
    setInbox([...holds, { ...makeHold(), threadId: ThreadId.make("unrelated") }]);
    await using screen = await render(inline());
    await expect.element(screen.getByText("1 of 4")).toBeVisible();
    expect(
      [...screen.container.querySelectorAll('[data-slot="attention-pill"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(["Test Server", "Laptop", "Mac mini", "VPS"]);
    expect(inbox.pending).not.toHaveBeenCalled();
    const note = () => screen.getByRole("textbox", { name: "Note to the agent" });
    const logs = () => screen.getByRole("checkbox", { name: "Truncate logs" });
    await logs().click();
    await note().fill("Preserve logs");
    expect(note().element().getAttribute("maxlength")).toBe("4000");
    await screen.getByRole("button", { name: "Laptop" }).click();
    await expect.element(screen.getByText("2 of 4")).toBeVisible();
    await expect.element(note()).toHaveValue("");
    await expect.element(logs()).toBeChecked();
    await note().fill("Laptop only");
    await screen.rerender(inline(true, ThreadId.make("other")));
    expect(card(screen)).toBeNull();
    await screen.rerender(inline());
    await screen.getByRole("button", { name: "Test Server" }).click();
    await expect.element(logs()).not.toBeChecked();
    await expect.element(note()).toHaveValue("Preserve logs");
    await screen.getByRole("button", { name: "Open in side panel" }).click();
    expect(document.querySelector('[data-slot="attention-side-panel"]')).not.toBeNull();
    expect(card(screen)).toBeNull();
    await screen.rerender(<Harness items={[inboxItem(holds[0]!)]} />);
    await expect.element(note()).toHaveValue("Preserve logs");
    await note().fill("Changed in the dock");
    await screen.rerender(inline());
    expect(document.querySelector('[data-slot="attention-side-panel"]')).toBeNull();
    await expect.element(note()).toHaveValue("Changed in the dock");
    await expect.element(logs()).not.toBeChecked();
    setInbox([{ ...holds[0]!, revision: 2 }]);
    await screen.rerender(inline(false));
    expect(getAnswerDraftStore().get(guardDraftKey(holds[0]!))).toBeUndefined();
    await expect.element(logs()).toBeChecked();
    await expect.element(note()).toHaveValue("");
    await expect.element(note()).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Deny all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Approve 3 selected" })).toBeDisabled();
    expect(commands.resolve).not.toHaveBeenCalled();
  } finally {
    for (const hold of holds) hidden.restore(`${env}:${hold.holdId}`);
  }
});

it("never lets a delayed empty fallback broadcast deletion of another window's new checklist", async () => {
  reset();
  setInbox(undefined);
  const hold = makeHold();
  const key = guardDraftKey(hold);
  const request = Promise.withResolvers<{
    environmentId: EnvironmentId;
    holds: DestructiveGuardHold[];
  }>();
  inbox.pending.mockReturnValue(Atom.make(Effect.promise(() => request.promise)));
  await using screen = await render(inline());
  await expect.element(screen.getByText(/Checking for destructive approvals/)).toBeVisible();
  const other = createAnswerDraftStore({ windowId: "other-window" });
  try {
    const selection = new Map(initialDestructiveSelection(guardHoldBatchView(hold).items));
    selection.set("worktrees", new Set());
    const draft = { selection, note: "Do not delete either worktree" };
    other.setGuardDraft(key, draft);
    await vi.waitFor(() => expect(getAnswerDraftStore().get(key)?.guardDraft).toEqual(draft));
    request.resolve({ environmentId: env, holds: [] });
    await vi.waitFor(() =>
      expect(screen.container.textContent).not.toContain("Checking for destructive approvals"),
    );
    // A later message on the same channel is a barrier for any deletion the read broadcast.
    getAnswerDraftStore().claimLease("barrier", "dock");
    await vi.waitFor(() => expect(other.get("barrier")).toBeDefined());
    expect(other.get(key)?.guardDraft).toEqual(draft);
    expect(getAnswerDraftStore().get(key)?.guardDraft).toEqual(draft);
    setInbox([hold]);
    await screen.rerender(inline());
    await expect
      .element(screen.getByRole("checkbox", { name: "Remove stale worktrees" }))
      .not.toBeChecked();
    await expect
      .element(screen.getByRole("textbox", { name: "Note to the agent" }))
      .toHaveValue(draft.note);
  } finally {
    other.dispose();
    getAnswerDraftStore().remove("barrier");
    getAnswerDraftStore().remove(key);
  }
});

const otherThread = { ...threadRef, threadId: ThreadId.make("other") };

function PanelHost() {
  const host = useThreadRouteRef();
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, host),
  );
  return surface?.kind === "attention" ? <AttentionSidePanel /> : null;
}

function ThreadPage() {
  const other = useLocation({ select: (location) => location.searchStr === "?thread=other" });
  return (
    <>
      <AttentionNotificationCoordinator />
      {other ? <div>Another thread</div> : inline()}
      <PanelHost />
    </>
  );
}

it("moves a background approval into the current thread's tab only while it can render there", async () => {
  reset();
  const hold = makeHold();
  const key = guardDraftKey(hold);
  setInbox([hold]);
  getAnswerDraftStore().claimLease(key, "popout");
  const store = useRightPanelStore.getState();
  const open = () => page.getByRole("button", { name: "Open in side panel" }).click();
  const note = () => page.getByRole("textbox", { name: "Note to the agent" });
  const logs = () => page.getByRole("checkbox", { name: "Truncate logs" });
  const inPanel = () => document.querySelector('[data-slot="attention-side-panel"] textarea');
  const ui = (mounted: boolean) => (
    <>
      <AttentionNotificationCoordinator />
      {mounted && <PanelHost />}
    </>
  );
  await using screen = await render(ui(false), { router: "/?thread=other" });
  try {
    await logs().click();
    await note().fill("Keep the logs");
    await open();
    // No outlet mounted (for example while a view is loading). Keep the form in the dock.
    expect(inPanel()).toBeNull();
    await expect.element(note()).toHaveValue("Keep the logs");
    await screen.rerender(ui(true));
    expect(inPanel()).toBe(note().element());
    expect(screen.router!.state.location.searchStr).toBe("?thread=other");
    expect(document.querySelectorAll('[data-slot="destructive-approve"]')).toHaveLength(1);
    await expect.element(logs()).not.toBeChecked();
    await note().fill("Keep these for the report");
    const { storage, name } = useRightPanelStore.persist.getOptions();
    const saved = await storage!.getItem(name!);
    expect(JSON.stringify(saved)).not.toContain('"attention"');
    await act(() => store.close(otherThread));
    expect(inPanel()).toBeNull();
    await expect.element(note()).toHaveValue("Keep these for the report");
    await open();
    expect(inPanel()).toBe(note().element());
    await act(() => store.open(otherThread, "diff"));
    expect(inPanel()).toBeNull();
    await open();
    await act(() => store.closeSurface(otherThread, "attention"));
    expect(inPanel()).toBeNull();
    await expect.element(logs()).not.toBeChecked();
    await open();
    const answer = Promise.withResolvers<ReturnType<typeof success>>();
    commands.resolve.mockReturnValue(answer.promise);
    await page.getByRole("button", { name: "Approve 2 selected" }).click();
    await act(() => store.closeSurface(otherThread, "attention"));
    await expect.element(page.getByRole("button", { name: "Approve 2 selected" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Deny all" })).toBeDisabled();
    expect(commands.resolve).toHaveBeenCalledTimes(1);
    await act(() => answer.resolve(success({ ...hold, status: "resolved" })));
    await vi.waitFor(() => expect(card(screen)).toBeNull());
  } finally {
    store.closeSurface(otherThread, "diff");
    getAnswerDraftStore().remove(key);
  }
});

const activeShell = makeThreadFixture({ environmentId: env, id: threadRef.threadId });

it("keeps an irreversible deselection and note in both windows across archive and reopen", async () => {
  reset();
  const hold = makeHold();
  const key = guardDraftKey(hold);
  const other = createAnswerDraftStore({ windowId: "archive-peer" });
  const shells = Atom.make([activeShell]);
  const items = Atom.make([inboxItem(hold)]);
  inbox.pending.mockImplementation(() =>
    Atom.make(
      AsyncResult.success({
        environmentId: env,
        holds: [hold],
        draftsAtStart: new WeakSet([getAnswerDraftStore().get(key)!]),
      }),
    ),
  );
  inbox.read.mockImplementation(function useInbox() {
    return {
      byEnvironment: new Map([[env, { environmentId: env, items: useAtomValue(items) }]]),
      guardHoldEnvironments: new Set([env]),
      awaitedEnvironments: new Set(),
    };
  });
  const registry = AtomRegistry.make();
  const read = vi.spyOn(quietAllThreadShellsAtom, "read").mockImplementation((get) => get(shells));
  try {
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AttentionNotificationCoordinator />
      </RegistryContext.Provider>,
    );
    const worktrees = () => screen.getByRole("checkbox", { name: "Remove stale worktrees" });
    const note = () => screen.getByRole("textbox", { name: "Note to the agent" });
    await worktrees().click();
    await note().fill("Keep both worktrees");
    const draft = getAnswerDraftStore().get(key)?.guardDraft;
    await vi.waitFor(() => expect(other.get(key)?.guardDraft).toEqual(draft));
    // Inbox removal can also beat the archive event to this window.
    await act(() => registry.set(items, []));
    expect(getAnswerDraftStore().get(key)?.guardDraft).toEqual(draft);
    await act(() => registry.set(items, [inboxItem(hold)]));
    inbox.pending.mockClear();
    await act(() => registry.set(shells, [{ ...activeShell, archivedAt: hold.createdAt }]));
    await act(() => registry.set(items, []));
    expect(card(screen)).toBeNull();
    await act(() => registry.set(shells, []));
    expect(inbox.pending).not.toHaveBeenCalled();
    await act(() => registry.set(shells, [activeShell]));
    await act(() => registry.set(items, [inboxItem(hold)]));
    await expect.element(worktrees()).not.toBeChecked();
    await expect.element(note()).toHaveValue("Keep both worktrees");
    getAnswerDraftStore().claimLease("archive-barrier", "dock");
    await vi.waitFor(() => expect(other.get("archive-barrier")).toBeDefined());
    expect(other.get(key)?.guardDraft).toEqual(draft);
  } finally {
    read.mockRestore();
    registry.dispose();
    other.dispose();
    getAnswerDraftStore().remove("archive-barrier");
    getAnswerDraftStore().remove(key);
  }
});

it.each(["stale miss", "pending hold"])(
  "retires a remote resolution on the first fresh fallback miss and stops polling after a %s",
  async (first) => {
    reset();
    setInbox(undefined);
    using _timers = fakeTimers();
    const hold = makeHold();
    const key = guardDraftKey(hold);
    const drafts = getAnswerDraftStore();
    let reads = 0;
    const query = Atom.make((get) => {
      reads++;
      const timer = setInterval(() => get.refreshSelf(), 30_000);
      get.addFinalizer(() => clearInterval(timer));
      const entry = drafts.get(key);
      return AsyncResult.success({
        environmentId: env,
        holds: reads === 1 && first === "pending hold" ? [hold] : [],
        draftsAtStart: new WeakSet(entry ? [entry] : []),
      });
    }).pipe(Atom.setIdleTTL(0));
    inbox.pending.mockReturnValue(query);
    const registry = AtomRegistry.make({
      initialValues: [[quietAllThreadShellsAtom, [activeShell], { skipInitialRun: true }]],
    });
    try {
      const stop = registry.mount(query);
      drafts.claimLease(key, "popout");
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <AttentionNotificationCoordinator />
        </RegistryContext.Provider>,
      );
      stop();
      expect(drafts.get(key)?.lease).toBe("popout");
      expect(reads).toBe(1);
      if (first === "pending hold") expect(card(screen)).not.toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(drafts.get(key)).toBeUndefined();
      expect(card(screen)).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(90_000));
      expect(reads).toBe(2);
    } finally {
      registry.dispose();
      drafts.remove(key);
    }
  },
);

it("restores one dock queue for a fallback hold and a question across thread navigation and recovery", async () => {
  reset();
  const hold = makeHold();
  const questionEnv = EnvironmentId.make("env-2");
  const question = {
    kind: "user_input",
    environmentId: questionEnv,
    threadId: "waiting",
    threadTitle: "Waiting",
    itemId: "ordinary",
    requestId: "ordinary",
    projectId: project,
    createdAt: hold.createdAt,
    questionCount: 1,
  };
  const current = new Map<string, { environmentId: string; items: unknown[] }>([
    [questionEnv, { environmentId: questionEnv, items: [question] }],
  ]);
  const snapshots = Atom.make(current);
  inbox.read.mockImplementation(function useSnapshots() {
    return {
      byEnvironment: useAtomValue(snapshots),
      guardHoldEnvironments: new Set([env]),
      awaitedEnvironments: new Set([env]),
    };
  });
  inbox.pending.mockReturnValue(
    Atom.make(AsyncResult.success({ environmentId: env, holds: [hold] })),
  );
  const registry = AtomRegistry.make({
    initialValues: [[quietAllThreadShellsAtom, [activeShell], { skipInitialRun: true }]],
  });
  try {
    const ui = () => (
      <RegistryContext.Provider value={registry}>
        <ThreadPage />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui(), { router: "/?thread=home" });
    const dock = () => screen.container.querySelector('[data-slot="attention-dock"]');
    const note = () => page.getByRole("textbox", { name: "Note to the agent" });
    await note().fill("Still reviewing");
    await screen.getByRole("button", { name: "Open in side panel" }).last().click();
    expect(document.querySelector('[data-slot="attention-side-panel"] textarea')).not.toBeNull();
    await expect.element(note()).toHaveValue("Still reviewing");
    await act(() => screen.router!.history.push("/?thread=other"));
    await expect.element(screen.getByText("Another thread")).toBeVisible();
    expect(document.querySelector('[data-slot="attention-side-panel"]')).toBeNull();
    expect(dock()?.querySelectorAll('[data-slot="attention-pill"]')).toHaveLength(2);
    expect(dock()?.querySelectorAll('[data-slot="attention-card"]')).toHaveLength(1);
    await screen.getByRole("button", { name: "Delete build caches", exact: true }).click();
    await expect.element(note()).toHaveValue("Still reviewing");
    await act(() =>
      registry.set(
        snapshots,
        new Map(current).set(env, { environmentId: env, items: [inboxItem(hold)] }),
      ),
    );
    expect(dock()?.querySelectorAll('[data-slot="attention-pill"]')).toHaveLength(2);
    inbox.pending.mockReturnValue(
      Atom.make(
        AsyncResult.success({
          environmentId: env,
          holds: [],
          draftsAtStart: new WeakSet([getAnswerDraftStore().get(guardDraftKey(hold))!]),
        }),
      ),
    );
    await act(() =>
      registry.set(snapshots, new Map(current).set(env, { environmentId: env, items: [] })),
    );
    await expect.element(screen.getByText("Ordinary question")).toBeVisible();
    expect(dock()?.querySelectorAll('[data-slot="attention-pill"]')).toHaveLength(0);
    expect(getAnswerDraftStore().get(guardDraftKey(hold))).toBeUndefined();
  } finally {
    registry.dispose();
    getAnswerDraftStore().prune(new Set());
  }
});

it.each(["expiry", "remote resolution"])(
  "removes a leased fallback on %s while the inbox is unavailable",
  async (reason) => {
    reset();
    setInbox(undefined);
    const hold = makeHold();
    const key = guardDraftKey(hold);
    const query = Atom.make(AsyncResult.success({ environmentId: env, holds: [hold] }));
    inbox.pending.mockReturnValue(query);
    const registry = AtomRegistry.make({
      initialValues: [[quietAllThreadShellsAtom, [], { skipInitialRun: true }]],
    });
    try {
      getAnswerDraftStore().claimLease(key, "popout");
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <AttentionNotificationCoordinator />
        </RegistryContext.Provider>,
      );
      await expect.element(screen.getByRole("checkbox", { name: "Truncate logs" })).toBeVisible();
      if (reason === "expiry") {
        const end = Date.parse(hold.expiresAt);
        const deadline = deadlineStore(end);
        const clock = vi.spyOn(Date, "now").mockReturnValue(end);
        try {
          await act(() => deadline.refresh());
        } finally {
          clock.mockRestore();
        }
      } else {
        await act(() =>
          registry.set(query, AsyncResult.success({ environmentId: env, holds: [] })),
        );
      }
      await vi.waitFor(() => expect(card(screen)).toBeNull());
      expect(commands.resolve).not.toHaveBeenCalled();
    } finally {
      registry.dispose();
      getAnswerDraftStore().remove(key);
    }
  },
);

it("checks pending holds without an inbox, retries a failed read, and removes an answered draft immediately", async () => {
  reset();
  const hold = makeHold();
  setInbox(undefined);
  let reads = 0;
  const query = Atom.make(() => {
    reads++;
    return reads === 1
      ? AsyncResult.failure(Cause.fail("unavailable"))
      : AsyncResult.success({
          environmentId: env,
          holds: [hold, { ...hold, threadId: ThreadId.make("other") }],
        });
  });
  inbox.pending.mockReturnValue(query);
  await using screen = await render(<ThreadPage />, { router: "/?thread=home" });
  await expect.element(screen.getByText("Could not load destructive approvals.")).toBeVisible();
  expect(inbox.pending).toHaveBeenCalledWith({
    environmentId: env,
    input: { threadId: hold.threadId, statuses: ["pending"] },
  });
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByRole("checkbox", { name: "Truncate logs" })).toBeVisible();
  expect(reads).toBe(2);
  expect(screen.container.querySelectorAll('[data-slot="attention-pill"]')).toHaveLength(0);
  await screen.getByRole("textbox", { name: "Note to the agent" }).fill("No");
  expect(getAnswerDraftStore().get(guardDraftKey(hold))?.guardDraft?.note).toBe("No");
  await screen.getByRole("button", { name: "Open in side panel" }).click();
  const floating = document.querySelector('[data-slot="attention-side-panel"]');
  expect(floating?.querySelector("textarea")?.value).toBe("No");
  await page.getByRole("button", { name: "Close side panel" }).click();
  expect(floating?.isConnected).toBe(false);
  await expect
    .element(screen.getByRole("textbox", { name: "Note to the agent" }))
    .toHaveValue("No");
  commands.resolve.mockResolvedValue(success({ ...hold, status: "resolved" }));
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() => expect(card(screen)).toBeNull());
  expect(getAnswerDraftStore().get(guardDraftKey(hold))).toBeUndefined();
  setInbox([hold]);
  await screen.rerender(<ThreadPage />);
  expect(card(screen)).toBeNull();
});

it("does not list unsupported holds and replaces a connecting read with the live inbox", async () => {
  reset();
  setInbox(undefined, false);
  await using screen = await render(inline());
  expect(inbox.pending).not.toHaveBeenCalled();
  setInbox(undefined);
  inbox.pending.mockReturnValue(Atom.make(AsyncResult.initial()));
  await screen.rerender(inline());
  await expect.element(screen.getByText(/Checking for destructive approvals/)).toBeVisible();
  setInbox([makeHold()]);
  await screen.rerender(inline());
  await expect.element(screen.getByRole("checkbox", { name: "Truncate logs" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Checking for destructive approvals");
});

it("marks a stopped attempt as connecting without starting a second retry loop", async () => {
  using _timers = fakeTimers();
  const registry = AtomRegistry.make();
  const raw = Atom.make<AsyncResult.AsyncResult<number | null, string>>(
    AsyncResult.success(1, { waiting: true }),
  );
  const inbox = recoveringInbox(Atom.map(raw, toLiveSubscriptionState<number | null, string>));
  try {
    registry.mount(inbox);
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 1 });
    registry.set(raw, AsyncResult.success(null, { waiting: true }));
    expect(registry.get(inbox)).toEqual({ state: { status: "connecting" }, delay: 0 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.get(inbox).state.status).toBe("connecting");
    registry.set(raw, AsyncResult.success(2, { waiting: true }));
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 2 });
  } finally {
    registry.dispose();
  }
});

it("retries the shared failed stream with backoff, resets on recovery and clears pending retries", async () => {
  using _timers = fakeTimers();
  const registry = AtomRegistry.make();
  let attempts = 0;
  const raw = Atom.make((): AsyncResult.AsyncResult<number, string> => {
    attempts++;
    return attempts === 3
      ? AsyncResult.success(3, { waiting: true })
      : AsyncResult.failure(Cause.fail(`read ${attempts}`));
  });
  const source = Atom.map(raw, toLiveSubscriptionState<number, string>);
  const inbox = recoveringInbox(source);
  const stop = registry.mount(inbox);
  const other = registry.mount(inbox);
  try {
    expect(registry.get(inbox).state.status).toBe("failed");
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.get(inbox).delay).toBe(2000);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 3 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(attempts).toBe(3);
    registry.refresh(raw);
    expect(registry.get(inbox).delay).toBe(1000);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      expect(registry.get(inbox).delay).toBe(delay);
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(attempts).toBe(11);
    stop();
    other();
    await vi.advanceTimersByTimeAsync(30000);
    expect(attempts).toBe(11);
  } finally {
    registry.dispose();
  }
});
