/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore, type ComponentType, type ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { THREAD_CONTEXT_DROP_EVENT } from "../../components/chat/threadContextDrag";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { act, render } from "../../../test/render";
import { useReportFocusRightPanel } from "../focusMode/FocusModeLayoutContext";
import { FocusShell } from "../focusMode/FocusShell";
import {
  FOCUS_MODE_PREFERENCES_KEY,
  writeFocusModePreferences,
} from "../focusMode/focusModePreferences";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import {
  finishWorkstreamReferenceDrag,
  startWorkstreamReferenceDrag,
  workstreamDragType,
} from "../workstreams/workstreamReferenceDrop";
import { usePopoutSlotStore } from "./popoutSlotStore";
import { threadSlot, workstreamSlot } from "./popoutSlots";
import { setDockedMainOutletWidth } from "./windowedDockLayout";

// What the panes read from the app, held where the tests can change it. `navigate` moves the main
// chat the way the router would, so a drop that opens a thread in main changes what is mounted.
const harness = vi.hoisted(() => {
  type Main = { environmentId: string; threadId: string };
  const listeners = new Set<() => void>();
  let main: Main | null = null;
  const setMain = (next: Main | null) => {
    main = next;
    for (const listener of listeners) listener();
  };
  return {
    navigate: vi.fn((options: { params: Main }) => setMain(options.params)),
    /** One entry per drop a composer took: which composer, and which threads it was given. */
    composerDrops: [] as Array<{ composer: string; threads: string[] }>,
    /** One entry per Workstream the chat column inserted as a link: which chat, and which one. */
    workstreamLinks: [] as Array<{ chat: string; workstream: string }>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getMain: () => main,
    setMain,
  };
});

// A real sidebar is the drag source: its rows run the same pointer sensor and drop protocol the
// thread list does, and a selection of several rows drags them all.
vi.mock("../../components/Sidebar", async () => {
  const { RegistryContext } = await import("@effect/atom-react");
  const { Atom, AtomRegistry } = await import("effect/reactivity");
  const { WorkstreamNativeSidebar } =
    await import("../../components/workstreams/WorkstreamNativeSidebar");
  const registry = AtomRegistry.make();
  const state = Atom.make({
    workstreams: [],
    environments: [
      { environmentId: "environment-local", status: "ready", confirmed: true, workstreamCount: 0 },
    ],
    assignmentsByThreadKey: new Map(),
    pendingThreadKeys: new Set(),
    canCreate: false,
  });
  const controller = {
    state,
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
  const threads = ["a", "b", "c", "d"].map((letter) => ({
    environmentId: "environment-local",
    id: `thread-${letter}`,
    title: `Sidebar ${letter}`,
    pinnedAt: null,
  }));
  function SidebarStub() {
    return (
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller as never}
          threads={threads as never}
          renderThread={(entry) => <li style={{ height: 48 }}>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
          placeThread={async () => false}
        />
      </RegistryContext.Provider>
    );
  }
  return { default: SidebarStub };
});

vi.mock("../../hooks/useShownThreadRouteTarget", async () => {
  const { useSyncExternalStore: subscribeToStore } = await import("react");
  return {
    useShownThreadRouteTarget: () => {
      const threadRef = subscribeToStore(harness.subscribe, harness.getMain);
      return {
        shownTarget: threadRef === null ? null : { kind: "server" as const, threadRef },
        modalOpen: false,
      };
    },
  };
});
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useQuietThreadShell: (ref: { threadId: string } | null) =>
    ref === null ? null : { title: `Title ${ref.threadId}`, deletedAt: null },
}));
vi.mock("../../state/shell", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useEnvironmentShellStatus: () => "live",
}));
vi.mock("../../state/threads", async (importOriginal) => {
  const Option = await import("effect/Option");
  return {
    ...(await importOriginal<object>()),
    useEnvironmentThread: () => ({ data: Option.none(), status: "empty" }),
  };
});
vi.mock("../../state/presentation", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const reachable = Atom.make(false);
  return { ...(await importOriginal<object>()), environmentUnreachableAtom: () => reachable };
});
vi.mock("../../components/ThreadRouteView", () => ({ useOpenThreadFamily: () => undefined }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigate: () => harness.navigate,
}));

// A chat laid out the way the real one is: a transcript that takes the drop hook, and under it a
// composer in the real overlay, centered at a narrower width, with a drop target of its own.
vi.mock("../../components/ChatView", async () => {
  const { use, useRef } = await import("react");
  const { scopeThreadRef: scope, scopedThreadKey: keyOf } =
    await import("@t3tools/client-runtime/environment");
  const { BackgroundThreadContext: Background } =
    await import("../../components/chat/backgroundThread");
  const { threadContextDropTargetProps, useThreadContextDrop } =
    await import("../../components/chat/threadContextDrag");
  const { ComposerLayout, ComposerLayoutLane } = await import("../composer/ComposerLayout");
  const { workstreamReferenceDropHandlers } =
    await import("../workstreams/workstreamReferenceDrop");
  const { useThreadPaneDrop } = await import("./useThreadPaneDrop");

  function ChatViewStub(props: {
    environmentId: string;
    threadId: string;
    embedded?: { hostRef: { threadId: string } };
    draftId?: string;
  }) {
    const ref = scope(props.environmentId as never, props.threadId as never);
    const background = use(Background);
    const { attach, props: dropProps } = useThreadPaneDrop({
      threadRef: ref,
      embedded: props.embedded !== undefined,
      background,
      draft: props.draftId !== undefined,
    });
    const composerRef = useRef<HTMLFormElement | null>(null);
    useThreadContextDrop(composerRef, ref.environmentId, keyOf(ref), (refs, isActive) => {
      if (!isActive()) return;
      harness.composerDrops.push({
        composer: props.threadId,
        threads: refs.map((dropped) => dropped.threadId),
      });
    });
    // The real chat column takes a dragged Workstream as a link, except where a pane takes it.
    const workstreamHandlers = workstreamReferenceDropHandlers((reference) =>
      harness.workstreamLinks.push({ chat: props.threadId, workstream: reference.id }),
    );
    return (
      <section
        {...workstreamHandlers}
        data-chat-column=""
        data-testid="chat"
        data-thread-id={props.threadId}
        data-embedded={String(props.embedded !== undefined)}
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            {...dropProps}
            ref={attach}
            data-testid="timeline"
            className="relative flex min-h-0 flex-1 flex-col bg-background"
          >
            <p className="p-3">Messages of {props.threadId}</p>
          </div>
          <ComposerLayout hero={false}>
            <ComposerLayoutLane>
              <div
                data-chat-composer-stack="true"
                className="pointer-events-auto relative z-10 mx-auto w-full"
                style={{ maxWidth: 400 }}
              >
                <form
                  ref={composerRef}
                  {...threadContextDropTargetProps()}
                  data-chat-composer-form="true"
                  aria-label={`Composer ${props.threadId}`}
                  className="h-24 rounded-xl border bg-card p-3"
                >
                  Composer of {props.threadId}
                </form>
              </div>
            </ComposerLayoutLane>
          </ComposerLayout>
        </div>
      </section>
    );
  }
  return { default: ChatViewStub };
});

import RealChatView from "../../components/ChatView";

// The stand-in above takes the few props the stub reads, so a draft or a side chat can be mounted.
const ChatView = RealChatView as unknown as ComponentType<{
  environmentId: string;
  threadId: string;
  routeKind: "server" | "draft";
  embedded?: { hostRef: { threadId: string } };
  draftId?: string;
}>;

const env = EnvironmentId.make("environment-local");
const ref = (id: string): ScopedThreadRef => scopeThreadRef(env, ThreadId.make(id));
const a = ref("thread-a");
const b = ref("thread-b");
const c = ref("thread-c");
const d = ref("thread-d");
const SIDEBAR_WIDTH = 256;
const ESCAPE = { key: "Escape", code: "Escape", bubbles: true } as const;

type Point = { x: number; y: number };

function Workspace(props: {
  readonly panelOpen: boolean;
  readonly sideChat: boolean;
  readonly background: boolean;
  readonly draft: boolean;
}) {
  const main = useSyncExternalStore(harness.subscribe, harness.getMain);
  useReportFocusRightPanel({ enabled: true, occupied: props.panelOpen, maximized: false });
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="chat-column">
        {main === null ? null : (
          <BackgroundThreadContext value={props.background}>
            <ChatView
              environmentId={main.environmentId}
              threadId={main.threadId}
              routeKind={props.draft ? "draft" : "server"}
              {...(props.draft ? { draftId: "draft-1" } : {})}
            />
          </BackgroundThreadContext>
        )}
        {props.sideChat ? (
          // A side chat in the main chat's right panel: embedded, but not a pop-out.
          <div className="flex h-64 min-h-0 flex-col" data-testid="side-chat-host">
            <ChatView
              environmentId={env}
              threadId="thread-side"
              routeKind="server"
              embedded={{ hostRef: { threadId: "thread-c" } }}
            />
          </div>
        ) : null}
      </div>
      {props.panelOpen ? (
        <aside data-testid="right-panel" className="w-96 border-l p-3">
          Right panel
        </aside>
      ) : null}
    </div>
  );
}

function App(
  props: {
    readonly panelOpen?: boolean;
    readonly sideChat?: boolean;
    readonly background?: boolean;
    readonly draft?: boolean;
  } = {},
) {
  return (
    <FocusShell>
      <AppSidebarLayout>
        <Workspace
          panelOpen={props.panelOpen ?? false}
          sideChat={props.sideChat ?? false}
          background={props.background ?? false}
          draft={props.draft ?? false}
        />
      </AppSidebarLayout>
    </FocusShell>
  );
}

const slotPane = (slot: "left" | "right") =>
  document.querySelector<HTMLElement>(`[data-jones-popout-slot="${slot}"]`);
const paneTimeline = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>('[data-testid="timeline"]') ?? null;
const paneHeader = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>("[data-jones-popout-header]") ?? null;
const paneComposer = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>("form") ?? null;
const gutterZone = (slot: "left" | "right") =>
  document.querySelector<HTMLElement>(`[data-jones-popout-gutter-drop="${slot}"]`);
const mainChat = () =>
  document.querySelector<HTMLElement>('[data-testid="chat"][data-embedded="false"]');
const mainTimeline = () =>
  mainChat()?.querySelector<HTMLElement>('[data-testid="timeline"]') ?? null;
const mainComposer = () => mainChat()?.querySelector<HTMLElement>("form") ?? null;
const mainOverlay = () =>
  mainChat()?.querySelector<HTMLElement>("[data-chat-composer-overlay]") ?? null;
const overElements = () => [...document.querySelectorAll("[data-thread-context-over]")];
const labelOf = (element: Element) =>
  getComputedStyle(element, "::after").content.replaceAll('"', "");
const slots = () => {
  const { left, right } = usePopoutSlotStore.getState();
  return { left, right };
};

function pointIn(element: Element | null, fx = 0.5, fy = 0.5): Point {
  if (element === null) throw new Error("No element to aim at");
  const { left, top, width, height } = element.getBoundingClientRect();
  if (width === 0 || height === 0) throw new Error("The element to aim at has no size");
  return { x: left + width * fx, y: top + height * fy };
}

/** The sidebar row for a thread: the card the drag is lifted from. */
function sidebarRow(thread: ScopedThreadRef) {
  const entry = { environmentId: thread.environmentId, id: thread.threadId };
  const row = [...document.querySelectorAll<HTMLElement>("[data-personal-thread]")].find(
    (candidate) => candidate.dataset.personalThread === personalThreadKey(entry as never),
  );
  if (row === undefined) throw new Error(`No sidebar row for ${thread.threadId}`);
  return row;
}

function pointer(target: EventTarget, type: string, at: Point, buttons = 1) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 1,
      button: 0,
      buttons,
      clientX: at.x,
      clientY: at.y,
    }),
  );
}

/** Presses a sidebar row and moves it, in one go, to `to`, as a real drag would. */
function dragTo(thread: ScopedThreadRef, to: Point) {
  const row = sidebarRow(thread);
  return act(() => {
    pointer(row, "pointerdown", pointIn(row));
    pointer(document, "pointermove", to);
  });
}
const moveTo = (to: Point) => act(() => pointer(document, "pointermove", to));
const release = (at: Point) => act(() => pointer(document, "pointerup", at, 0));
const pressEscape = () =>
  act(() => void document.dispatchEvent(new KeyboardEvent("keydown", ESCAPE)));

async function setViewport(width: number) {
  const target = { width, height: 1000 };
  const changes = window.innerWidth !== target.width || window.innerHeight !== target.height;
  let resizedTo: { width: number; height: number } | null = null;
  const onResize = () => {
    resizedTo = { width: window.innerWidth, height: window.innerHeight };
  };
  window.addEventListener("resize", onResize);
  try {
    await page.viewport(target.width, target.height);
    await expect.poll(() => window.innerWidth).toBe(width);
    // The resize event can land after the new width does, and a sidebar drag cancels on resize,
    // so a drag started before it arrives would end on its own.
    if (changes) await expect.poll(() => resizedTo).toEqual(target);
  } finally {
    window.removeEventListener("resize", onResize);
  }
}

function resetState() {
  localStorage.removeItem(FOCUS_MODE_PREFERENCES_KEY);
  localStorage.removeItem(FOCUS_SIDEBAR_WIDTH_STORAGE_KEY);
  localStorage.removeItem("chat_thread_sidebar_open");
  localStorage.removeItem("jones:workstreams:unassigned-collapsed");
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_WIDTH));
  useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  usePopoutSlotStore.setState({ left: null, right: null });
  useThreadSelectionStore.getState().clearSelection();
  harness.setMain(null);
  harness.navigate.mockClear();
  harness.composerDrops.length = 0;
  harness.workstreamLinks.length = 0;
  finishWorkstreamReferenceDrag();
  setDockedMainOutletWidth(null);
}

/** A wide enough window that the chat column is much wider than the composer in it. */
async function fixture(options: { readonly focus: boolean }) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  resetState();
  if (options.focus) {
    writeFocusModePreferences({ manualFocusModeEnabled: true, focusModeWidthPercent: 70 });
  }
  await setViewport(options.focus ? 1920 : 1512);
  return {
    async [Symbol.asyncDispose]() {
      resetState();
      localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
      await page.viewport(original.width, original.height);
    },
  };
}

async function mount(
  ui: ReactElement,
  input: { readonly main: ScopedThreadRef; readonly ready: ReadonlyArray<() => Element | null> },
) {
  harness.setMain(input.main);
  const screen = await render(ui, { router: "/" });
  await expect.poll(() => input.ready.every((find) => find() !== null)).toBe(true);
  // The dragged rows are in the sidebar before any drag starts.
  await expect.poll(() => document.querySelectorAll("[data-personal-thread]").length).toBe(4);
  return screen;
}

describe("the main chat", () => {
  it("opens the dragged thread when it is released on the transcript", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });

    const over = pointIn(mainTimeline(), 0.5, 0.2);
    await dragTo(d, over);
    expect(overElements()).toEqual([mainTimeline()]);
    expect(mainTimeline()!.getAttribute("data-jones-pane-drop")).toBe("main");
    expect(labelOf(mainTimeline()!)).toBe("Drop to open thread");
    // The composer keeps its own, different highlight, so the two drops read apart.
    expect(overElements()).not.toContain(mainComposer());
    expect(harness.navigate).not.toHaveBeenCalled();

    await release(over);

    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "thread-d" },
    });
    await expect.poll(() => mainChat()?.dataset.threadId).toBe("thread-d");
    expect(harness.composerDrops).toEqual([]);
    expect(slots()).toEqual({ left: threadSlot(a), right: null });
    expect(overElements()).toEqual([]);
    expect(labelOf(mainTimeline()!)).not.toContain("Drop to");
  });

  it("opens only the first of several dragged threads", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });
    useThreadSelectionStore.setState({
      selectedThreadKeys: new Set([scopedThreadKey(b), scopedThreadKey(d)]),
    });
    const dropped: string[][] = [];
    mainTimeline()!.addEventListener(THREAD_CONTEXT_DROP_EVENT, (event) => {
      dropped.push(
        (event as CustomEvent<ReadonlyArray<ScopedThreadRef>>).detail.map((one) => one.threadId),
      );
    });

    const over = pointIn(mainTimeline(), 0.5, 0.2);
    await dragTo(d, over);
    await release(over);

    expect(dropped).toEqual([["thread-b", "thread-d"]]);
    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "thread-b" },
    });
    expect(slots()).toEqual({ left: null, right: null });
  });

  it("does nothing for the thread it already shows", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });

    const over = pointIn(mainTimeline(), 0.5, 0.2);
    await dragTo(c, over);
    await release(over);

    expect(harness.navigate).not.toHaveBeenCalled();
    expect(slots()).toEqual({ left: null, right: null });
  });

  it("hands its thread to the pop-out the dropped thread came from", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [mainTimeline, () => paneTimeline("left")],
    });

    const over = pointIn(mainTimeline(), 0.5, 0.2);
    await dragTo(a, over);
    await release(over);

    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "thread-a" },
    });
    // Thread c moves to the pane thread a left, so no thread has two live chats.
    expect(slots()).toEqual({ left: threadSlot(c), right: threadSlot(b) });
    await expect.poll(() => mainChat()?.dataset.threadId).toBe("thread-a");
    expect(document.querySelectorAll('[data-thread-id="thread-a"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-thread-id="thread-c"]')).toHaveLength(1);
  });

  it("leaves the composer's own drop alone", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainComposer] });

    const over = pointIn(mainComposer());
    await dragTo(d, over);
    expect(overElements()).toEqual([mainComposer()]);
    expect(labelOf(mainTimeline()!)).not.toContain("Drop to");
    await release(over);

    expect(harness.composerDrops).toEqual([{ composer: "thread-c", threads: ["thread-d"] }]);
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(slots()).toEqual({ left: null, right: null });
  });

  it("gives the composer every thread of a multiple drag, not just the first", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainComposer] });
    useThreadSelectionStore.setState({
      selectedThreadKeys: new Set([scopedThreadKey(b), scopedThreadKey(d)]),
    });

    const over = pointIn(mainComposer());
    await dragTo(d, over);
    await release(over);

    expect(harness.composerDrops).toEqual([
      { composer: "thread-c", threads: ["thread-b", "thread-d"] },
    ]);
    expect(harness.navigate).not.toHaveBeenCalled();
  });

  it("takes no drop in the margin beside the centered composer", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainComposer] });
    const form = mainComposer()!.getBoundingClientRect();
    const column = mainChat()!.getBoundingClientRect();
    // Well inside the chat column, level with the editor, and clear of it on its left.
    const beside = { x: (column.left + form.left) / 2, y: form.top + form.height / 2 };
    expect(beside.x).toBeGreaterThan(column.left + 40);
    // At rest the overlay lets the transcript under it take the pointer, so it still scrolls.
    expect(getComputedStyle(mainOverlay()!).pointerEvents).toBe("none");
    expect(document.elementFromPoint(beside.x, beside.y)?.closest("[data-testid=timeline]")).toBe(
      mainTimeline(),
    );

    await dragTo(d, beside);
    expect(getComputedStyle(mainOverlay()!).pointerEvents).toBe("auto");
    expect(overElements()).toEqual([]);
    expect(labelOf(mainTimeline()!)).not.toContain("Drop to");
    await release(beside);

    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.composerDrops).toEqual([]);
    expect(mainChat()?.dataset.threadId).toBe("thread-c");
    expect(getComputedStyle(mainOverlay()!).pointerEvents).toBe("none");
  });

  it("takes no drop as a draft, behind Settings, or as a side chat that is not a pop-out", async () => {
    await using _fixture = await fixture({ focus: true });
    await using screen = await mount(<App draft />, { main: c, ready: [mainTimeline] });
    expect(mainTimeline()!.hasAttribute("data-thread-context-drop")).toBe(false);

    await act(async () => screen.rerender(<App background />));
    await expect.poll(() => mainTimeline()).not.toBeNull();
    expect(mainTimeline()!.hasAttribute("data-thread-context-drop")).toBe(false);

    await act(async () => screen.rerender(<App sideChat />));
    await expect.poll(() => document.querySelector('[data-embedded="true"]')).not.toBeNull();
    const side = document.querySelector<HTMLElement>(
      '[data-embedded="true"] [data-testid=timeline]',
    )!;
    expect(side.hasAttribute("data-thread-context-drop")).toBe(false);
    // The main chat beside it is still a target.
    expect(mainTimeline()!.hasAttribute("data-thread-context-drop")).toBe(true);

    const over = pointIn(side, 0.5, 0.2);
    await dragTo(d, over);
    expect(overElements()).toEqual([]);
    await release(over);
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(slots()).toEqual({ left: null, right: null });
  });
});

describe("empty Focus Mode gutters", () => {
  it.each(["left", "right"] as const)(
    "opens the dragged thread in the %s gutter it is released on",
    async (side) => {
      await using _fixture = await fixture({ focus: true });
      await using _screen = await mount(<App />, {
        main: c,
        ready: [() => gutterZone("left"), () => gutterZone("right"), mainTimeline],
      });

      const over = pointIn(gutterZone(side));
      // A drag in flight outlines the gutters before the pointer reaches one.
      await dragTo(d, pointIn(mainTimeline(), 0.5, 0.2));
      expect(document.documentElement.hasAttribute("data-thread-context-drag")).toBe(true);
      expect(getComputedStyle(gutterZone(side)!).outlineStyle).toBe("dashed");
      await moveTo(over);
      expect(overElements()).toEqual([gutterZone(side)]);
      expect(labelOf(gutterZone(side)!)).toBe(
        side === "left" ? "Drop to open in Left Gutter" : "Drop to open in Right Gutter",
      );
      await release(over);

      expect(slots()).toEqual(
        side === "left"
          ? { left: threadSlot(d), right: null }
          : { left: null, right: threadSlot(d) },
      );
      expect(harness.navigate).not.toHaveBeenCalled();
      await expect.poll(() => paneTimeline(side) !== null).toBe(true);
      expect(document.documentElement.hasAttribute("data-thread-context-drag")).toBe(false);
      expect(overElements()).toEqual([]);
    },
  );

  it("does nothing for the thread the main chat already shows, so it is never shown twice", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("left")] });

    const over = pointIn(gutterZone("left"));
    await dragTo(c, over);
    expect(overElements()).toEqual([gutterZone("left")]);
    await release(over);

    expect(slots()).toEqual({ left: null, right: null });
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-thread-id="thread-c"]')).toHaveLength(1);
    expect(gutterZone("left")).not.toBeNull();
  });

  it("moves a thread that sits in the other gutter instead of repeating it", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("right", d);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => gutterZone("left"), () => paneTimeline("right")],
    });

    const over = pointIn(gutterZone("left"));
    await dragTo(d, over);
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(d), right: null });
    await expect.poll(() => gutterZone("right")).not.toBeNull();
    expect(document.querySelectorAll('[data-thread-id="thread-d"]')).toHaveLength(1);
  });

  it("opens the first of several dragged threads", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("right")] });
    useThreadSelectionStore.setState({
      selectedThreadKeys: new Set([scopedThreadKey(b), scopedThreadKey(d)]),
    });

    const over = pointIn(gutterZone("right"));
    await dragTo(d, over);
    await release(over);

    expect(slots()).toEqual({ left: null, right: threadSlot(b) });
  });
});

describe("occupied pop-out panes", () => {
  async function mountPanes() {
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    return mount(<App />, {
      main: c,
      ready: [() => paneTimeline("left"), () => paneTimeline("right"), mainTimeline],
    });
  }

  it.each([
    { region: "transcript", find: paneTimeline },
    { region: "header", find: paneHeader },
  ])("swaps in the dragged thread when it is released on the pane's $region", async ({ find }) => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mountPanes();

    const over = pointIn(find("left"));
    await dragTo(d, over);
    expect(overElements()).toEqual([find("left")]);
    expect(find("left")!.getAttribute("data-jones-pane-drop")).toBe("swap");
    expect(labelOf(find("left")!)).toBe("Drop to swap thread");
    expect(slots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(d), right: threadSlot(b) });
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.composerDrops).toEqual([]);
    await expect
      .poll(() =>
        slotPane("left")?.querySelector("[data-thread-id]")?.getAttribute("data-thread-id"),
      )
      .toBe("thread-d");
    expect(document.querySelectorAll('[data-thread-id="thread-a"]')).toHaveLength(0);
    expect(overElements()).toEqual([]);
  });

  it("gives its composer the reference instead, and leaves the pane as it is", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mountPanes();

    const over = pointIn(paneComposer("left"));
    await dragTo(d, over);
    expect(overElements()).toEqual([paneComposer("left")]);
    expect(labelOf(paneTimeline("left")!)).not.toContain("Drop to");
    await release(over);

    expect(harness.composerDrops).toEqual([{ composer: "thread-a", threads: ["thread-d"] }]);
    expect(slots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    expect(harness.navigate).not.toHaveBeenCalled();
  });

  it("trades places with the other pop-out when its thread is dropped here", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mountPanes();

    const over = pointIn(paneTimeline("left"));
    await dragTo(b, over);
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(b), right: threadSlot(a) });
    await expect
      .poll(() =>
        slotPane("right")?.querySelector("[data-thread-id]")?.getAttribute("data-thread-id"),
      )
      .toBe("thread-a");
    expect(document.querySelectorAll('[data-thread-id="thread-b"]')).toHaveLength(1);
    expect(harness.navigate).not.toHaveBeenCalled();
  });

  it("exchanges with the main chat when the main chat's thread is dropped on it", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mountPanes();

    const over = pointIn(paneTimeline("right"));
    await dragTo(c, over);
    await release(over);

    // Thread c goes to the right pane, and the thread that was there takes the main chat.
    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "thread-b" },
    });
    expect(slots()).toEqual({ left: threadSlot(a), right: threadSlot(c) });
    await expect.poll(() => mainChat()?.dataset.threadId).toBe("thread-b");
    await expect
      .poll(() =>
        slotPane("right")?.querySelector("[data-thread-id]")?.getAttribute("data-thread-id"),
      )
      .toBe("thread-c");
    for (const id of ["a", "b", "c"]) {
      expect(document.querySelectorAll(`[data-thread-id="thread-${id}"]`)).toHaveLength(1);
    }
  });

  it("does nothing when the pane already shows the thread", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mountPanes();

    const over = pointIn(paneTimeline("left"));
    await dragTo(a, over);
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    expect(harness.navigate).not.toHaveBeenCalled();
  });

  it("swaps a parked pane too, which has no chat of its own", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", c);
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });
    await expect.poll(() => slotPane("left")?.dataset.jonesPopoutState).toBe("parked");

    const over = pointIn(slotPane("left")!.querySelector("p"));
    await dragTo(d, over);
    expect(overElements()).toHaveLength(1);
    expect(labelOf(overElements()[0]!)).toBe("Drop to swap thread");
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(d), right: null });
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(mainChat()?.dataset.threadId).toBe("thread-c");
  });
});

describe("the windowed dock", () => {
  it("swaps a thread into the docked pane and still opens one in the main chat", async () => {
    await using _fixture = await fixture({ focus: false });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [
        () => document.querySelector("[data-jones-popout-dock]"),
        () => paneTimeline("right"),
      ],
    });
    expect(document.querySelector("[data-focus-mode='off']")).not.toBeNull();

    const onDock = pointIn(paneTimeline("right"));
    await dragTo(d, onDock);
    expect(labelOf(paneTimeline("right")!)).toBe("Drop to swap thread");
    await release(onDock);
    expect(slots()).toEqual({ left: null, right: threadSlot(d) });
    expect(harness.navigate).not.toHaveBeenCalled();

    const onMain = pointIn(mainTimeline(), 0.5, 0.2);
    await dragTo(a, onMain);
    expect(labelOf(mainTimeline()!)).toBe("Drop to open thread");
    await release(onMain);
    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "thread-a" },
    });
    expect(slots()).toEqual({ left: null, right: threadSlot(d) });
  });

  it("takes no drop in the dock's composer margin either", async () => {
    await using _fixture = await fixture({ focus: false });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => paneTimeline("right")],
    });

    const dock = slotPane("right")!.getBoundingClientRect();
    const form = paneComposer("right")!.getBoundingClientRect();
    // The dock is barely wider than the editor, so use the strip under the editor's top edge.
    const beside = { x: dock.left + 4, y: form.top + form.height / 2 };
    await dragTo(d, beside);
    expect(overElements()).toEqual([]);
    await release(beside);

    expect(slots()).toEqual({ left: null, right: threadSlot(b) });
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.composerDrops).toEqual([]);
  });
});

describe("the right panel", () => {
  it("is not a drop target: nothing under it opens a gutter or moves the main chat", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App panelOpen />, {
      main: c,
      ready: [() => document.querySelector("[data-testid=right-panel]"), mainTimeline],
    });
    // The panel holds the right gutter, so its pop-out and drop zone are not mounted at all.
    expect(slotPane("right")).toBeNull();
    expect(gutterZone("right")).toBeNull();

    const over = pointIn(document.querySelector("[data-testid=right-panel]"));
    await dragTo(d, over);
    expect(overElements()).toEqual([]);
    await release(over);

    expect(slots()).toEqual({ left: null, right: threadSlot(b) });
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.composerDrops).toEqual([]);
  });

  it("keeps the left gutter as a drop target while the panel is open", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App panelOpen />, {
      main: c,
      ready: [() => gutterZone("left")],
    });

    const over = pointIn(gutterZone("left"));
    await dragTo(d, over);
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(d), right: null });
  });
});

describe("cancelling and other drags", () => {
  it("clears every highlight on Escape and changes nothing", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => gutterZone("left"), () => paneTimeline("right"), mainTimeline],
    });

    for (const find of [() => gutterZone("left"), mainTimeline, () => paneTimeline("right")]) {
      const over = pointIn(find(), 0.5, 0.2);
      await dragTo(d, over);
      expect(overElements()).toEqual([find()]);
      expect(labelOf(find()!)).toContain("Drop to");
      expect(document.documentElement.hasAttribute("data-thread-context-drag")).toBe(true);

      await pressEscape();
      expect(overElements()).toEqual([]);
      expect(labelOf(find()!)).not.toContain("Drop to");
      expect(document.documentElement.hasAttribute("data-thread-context-drag")).toBe(false);
      expect(getComputedStyle(mainOverlay()!).pointerEvents).toBe("none");

      // A release after the cancel is not a drop.
      await release(over);
      expect(slots()).toEqual({ left: null, right: threadSlot(b) });
      expect(harness.navigate).not.toHaveBeenCalled();
      expect(harness.composerDrops).toEqual([]);
    }
  });

  it("clears the highlight when the pointer leaves for somewhere that takes no drop", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => gutterZone("left"), mainComposer],
    });

    await dragTo(d, pointIn(gutterZone("left")));
    expect(overElements()).toEqual([gutterZone("left")]);
    const form = mainComposer()!.getBoundingClientRect();
    const column = mainChat()!.getBoundingClientRect();
    const nowhere = { x: (column.left + form.left) / 2, y: form.top + form.height / 2 };
    await moveTo(nowhere);
    expect(overElements()).toEqual([]);
    await release(nowhere);

    expect(slots()).toEqual({ left: null, right: null });
  });

  it("neither prevents nor stops a native drop nobody started, so a foreign drag is left alone", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });

    const transfer = new DataTransfer();
    transfer.setData(workstreamDragType, "workstream-1");
    const reached: string[] = [];
    document.addEventListener("drop", () => reached.push("document"), { once: true });
    const event = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });
    mainTimeline()!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(reached).toEqual(["document"]);
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.workstreamLinks).toEqual([]);
    expect(slots()).toEqual({ left: null, right: null });
  });
});

/** A Workstream card drag started in this window, as the sidebar's header starts one. */
function startWorkstreamDrag(id = "ws-1", name = "Alpha") {
  const source = document.createElement("div");
  document.body.append(source);
  const transfer = new DataTransfer();
  startWorkstreamReferenceDrag({ dataTransfer: transfer, currentTarget: source } as never, id, {
    id,
    name,
  });
  return {
    transfer,
    end() {
      finishWorkstreamReferenceDrag();
      source.remove();
    },
  };
}

function nativeDrag(target: Element, type: "dragover" | "drop", transfer: DataTransfer) {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer });
  return act(() => {
    target.dispatchEvent(event);
  }).then(() => event);
}

const paneOverElements = () => [...document.querySelectorAll("[data-workstream-pane-over]")];

describe("a dragged Workstream", () => {
  it("opens in an empty gutter, which says so while the pointer is over it", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("left")] });
    const drag = startWorkstreamDrag();

    const over = await nativeDrag(gutterZone("left")!, "dragover", drag.transfer);
    expect(over.defaultPrevented).toBe(true);
    expect(paneOverElements()).toEqual([gutterZone("left")]);
    expect(labelOf(gutterZone("left")!)).toBe("Drop to open Workstream");
    expect(document.documentElement.hasAttribute("data-workstream-drag")).toBe(true);

    const dropped = await nativeDrag(gutterZone("left")!, "drop", drag.transfer);
    expect(dropped.defaultPrevented).toBe(true);
    expect(slots()).toEqual({ left: workstreamSlot("ws-1"), right: null });
    expect(paneOverElements()).toEqual([]);
    expect(document.documentElement.hasAttribute("data-workstream-drag")).toBe(false);
    expect(harness.workstreamLinks).toEqual([]);
    expect(harness.navigate).not.toHaveBeenCalled();
    drag.end();
  });

  it("takes the other gutter's place when that one already shows it, so it is never in both", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openWorkstreamInSlot("right", "ws-1");
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => paneTimeline("left"), () => slotPane("right")],
    });
    const drag = startWorkstreamDrag();

    await nativeDrag(paneHeader("left")!, "dragover", drag.transfer);
    expect(labelOf(paneHeader("left")!)).toBe("Drop to switch Workstream");
    await nativeDrag(paneHeader("left")!, "drop", drag.transfer);

    expect(slots()).toEqual({ left: workstreamSlot("ws-1"), right: threadSlot(a) });
    drag.end();
  });

  it("replaces a thread when it is released on that pop-out's header", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await mount(<App />, { main: c, ready: [() => paneHeader("right")] });
    const drag = startWorkstreamDrag();

    const dropped = await nativeDrag(paneHeader("right")!, "drop", drag.transfer);

    expect(dropped.defaultPrevented).toBe(true);
    expect(slots()).toEqual({ left: null, right: workstreamSlot("ws-1") });
    drag.end();
  });

  it("replaces a thread when it is released on that pop-out's transcript, not the main chat's link drop", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => paneTimeline("left"), mainTimeline],
    });
    const drag = startWorkstreamDrag();

    await nativeDrag(paneTimeline("left")!, "dragover", drag.transfer);
    expect(paneOverElements()).toEqual([paneTimeline("left")]);
    expect(labelOf(paneTimeline("left")!)).toBe("Drop to switch Workstream");
    await nativeDrag(paneTimeline("left")!, "drop", drag.transfer);

    expect(slots()).toEqual({ left: workstreamSlot("ws-1"), right: null });
    // The chat column's capture handler stepped aside, so no link went into any composer.
    expect(harness.workstreamLinks).toEqual([]);
    drag.end();
  });

  it("is still added as a link when it is released on a pop-out's composer", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    await using _screen = await mount(<App />, { main: c, ready: [() => paneComposer("left")] });
    const drag = startWorkstreamDrag();

    await nativeDrag(paneComposer("left")!, "dragover", drag.transfer);
    expect(paneOverElements()).toEqual([]);
    const dropped = await nativeDrag(paneComposer("left")!, "drop", drag.transfer);

    expect(dropped.defaultPrevented).toBe(true);
    expect(harness.workstreamLinks).toEqual([{ chat: "thread-a", workstream: "ws-1" }]);
    expect(slots()).toEqual({ left: threadSlot(a), right: null });
    drag.end();
  });

  it("is added as a link on the main chat's transcript, which is not a pane to replace", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    await using _screen = await mount(<App />, { main: c, ready: [mainTimeline] });
    const drag = startWorkstreamDrag();

    await nativeDrag(mainTimeline()!, "dragover", drag.transfer);
    expect(paneOverElements()).toEqual([]);
    await nativeDrag(mainTimeline()!, "drop", drag.transfer);

    expect(harness.workstreamLinks).toEqual([{ chat: "thread-c", workstream: "ws-1" }]);
    expect(slots()).toEqual({ left: threadSlot(a), right: null });
    drag.end();
  });

  it("ignores a Workstream drag this window did not start", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("left")] });
    const transfer = new DataTransfer();
    transfer.setData(workstreamDragType, "ws-1");

    const over = await nativeDrag(gutterZone("left")!, "dragover", transfer);
    const dropped = await nativeDrag(gutterZone("left")!, "drop", transfer);

    expect(over.defaultPrevented).toBe(false);
    expect(dropped.defaultPrevented).toBe(false);
    expect(slots()).toEqual({ left: null, right: null });
  });

  it("ignores a drop whose payload is not the Workstream being dragged", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("left")] });
    const drag = startWorkstreamDrag("ws-1");
    const other = new DataTransfer();
    other.setData(workstreamDragType, "ws-2");

    const dropped = await nativeDrag(gutterZone("left")!, "drop", other);

    expect(dropped.defaultPrevented).toBe(false);
    expect(slots()).toEqual({ left: null, right: null });
    drag.end();
  });

  it("is dropped on nothing once the source is gone", async () => {
    await using _fixture = await fixture({ focus: true });
    await using _screen = await mount(<App />, { main: c, ready: [() => gutterZone("left")] });
    const drag = startWorkstreamDrag();
    drag.end();

    const dropped = await nativeDrag(gutterZone("left")!, "drop", drag.transfer);

    expect(dropped.defaultPrevented).toBe(false);
    expect(slots()).toEqual({ left: null, right: null });
  });

  it("leaves a dragged thread working on a Workstream gutter, which the thread then takes", async () => {
    await using _fixture = await fixture({ focus: true });
    usePopoutSlotStore.getState().openWorkstreamInSlot("left", "ws-missing");
    await using _screen = await mount(<App />, {
      main: c,
      ready: [() => document.querySelector('[data-jones-popout-kind="workstream"]')],
    });

    const notice = () =>
      document.querySelector<HTMLElement>(
        '[data-jones-popout-kind="workstream"] [data-jones-popout-notice]',
      );
    await expect.poll(notice).not.toBeNull();
    const over = pointIn(notice());
    await dragTo(d, over);
    expect(overElements()).toEqual([notice()]);
    await release(over);

    expect(slots()).toEqual({ left: threadSlot(d), right: null });
  });
});
