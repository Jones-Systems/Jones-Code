/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Profiler, useSyncExternalStore } from "react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ThreadUpdatesHeldContext, useHoldableAtomValue } from "../../state/threadUpdateHold";
import { useThreadPopoutStore, type ThreadPopout } from "../../threadPopoutStore";
import { act, render } from "../../../test/render";
import { useReportFocusRightPanel } from "../focusMode/FocusModeLayoutContext";
import { FocusShell } from "../focusMode/FocusShell";
import {
  FOCUS_MODE_PREFERENCES_KEY,
  writeFocusModePreferences,
} from "../focusMode/focusModePreferences";
import { setActiveFocusArrangement, useFocusModeSessionStore } from "../focusMode/focusModeSession";
import type { FocusModeLayoutPreference } from "../focusMode/resolveFocusLayout";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import { MAIN_RIGHT_INSET_PROPERTY } from "../focusMode/mainWorkspaceInsets";
import { POPOUT_SLOTS_STORAGE_KEY, usePopoutSlotStore } from "./popoutSlotStore";
import { threadSlot } from "./popoutSlots";
import { usePopoutThreadDetailsStore } from "./popoutThreadDetails";
import { usePopoutCommandPaletteItems } from "./usePopoutCommandPaletteItems";

// What the pop-outs read from the app, held where the tests can change it.
const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let main: { environmentId: string; threadId: string } | null = null;
  return {
    navigate: vi.fn(),
    shortcuts: [] as string[],
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getMain: () => main,
    setMain: (next: { environmentId: string; threadId: string } | null) => {
      main = next;
      for (const listener of listeners) listener();
    },
  };
});

// The thread list is its own feature; the sidebar chrome around it is real.
vi.mock("../../components/Sidebar", () => ({
  default: () => <div data-testid="thread-list" />,
}));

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

// Every thread but `ghost` has a shell; `ghost` is known to the server as deleted. Only
// `thread-a` belongs to a loaded project.
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useQuietThreadShell: (ref: { threadId: string } | null) =>
    ref === null || ref.threadId === "ghost"
      ? null
      : {
          title: `Title ${ref.threadId}`,
          deletedAt: null,
          projectId: ref.threadId === "thread-a" ? "project-a" : null,
        },
  useProject: (ref: { environmentId: string; projectId: string } | null) =>
    ref?.projectId === "project-a"
      ? {
          environmentId: ref.environmentId,
          workspaceRoot: "/repo/project-a",
          title: "Project Alpha",
          faviconPath: null,
          projectIcon: { kind: "emoji", emoji: "A" },
        }
      : null,
}));
vi.mock("../../state/shell", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useEnvironmentShellStatus: () => "live",
}));
vi.mock("../../state/threads", async (importOriginal) => {
  const Option = await import("effect/Option");
  return {
    ...(await importOriginal<object>()),
    useEnvironmentThread: (_environmentId: unknown, threadId: string | null) => ({
      data: Option.none(),
      status: threadId === "ghost" ? "deleted" : "empty",
    }),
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

// A chat that keeps the one thing a pop-out must not lose: its composer draft, in the draft store.
// It also takes its shortcuts the way the real chat does, so isolation between panes is real.
vi.mock("../../components/ChatView", async () => {
  const { use, useState } = await import("react");
  const { scopeThreadRef: scope } = await import("@t3tools/client-runtime/environment");
  const { BackgroundThreadContext } = await import("../../components/chat/backgroundThread");
  const { ComposerHandleContext } = await import("../../composerHandleContext");
  const { useComposerDraftStore: drafts, useComposerThreadDraft } =
    await import("../../composerDraftStore");
  const { useChatShortcuts } = await import("../../components/chat/useChatShortcuts");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");

  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
    { key: "ctrl+shift+x", command: "thread.stop", when: "!terminalFocus" },
  ]);
  const shortcutContext = {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: true,
    isDesktop: false,
    modelPickerOpen: false,
  };

  function ChatViewStub(props: {
    environmentId: string;
    threadId: string;
    embedded?: {
      hostRef: { threadId: string };
      runShellCommand: (command: string) => void;
    };
  }) {
    const ref = scope(props.environmentId as never, props.threadId as never);
    const draft = useComposerThreadDraft(ref);
    const background = use(BackgroundThreadContext);
    const handle = use(ComposerHandleContext);
    const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
    useChatShortcuts({
      enabled: props.embedded === undefined,
      embedded: props.embedded !== undefined,
      composerElement,
      keybindings,
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: {
        current: {
          isModelPickerOpen: () => false,
          toggleModelPicker: () => void harness.shortcuts.push(`model:${props.threadId}`),
        } as never,
      },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: {
        "thread.stop": () => void harness.shortcuts.push(`stop:${props.threadId}`),
      },
      fallback: () => undefined,
    });
    return (
      <section
        data-testid="chat"
        data-thread-id={props.threadId}
        data-embedded={String(props.embedded !== undefined)}
        data-host-thread={props.embedded?.hostRef.threadId ?? ""}
        data-background={String(background)}
        data-composer-handle={handle === null ? "none" : "some"}
      >
        <div ref={setComposerElement}>
          <textarea
            aria-label={`Message ${props.threadId}`}
            value={draft.prompt}
            onChange={(event) => drafts.getState().setPrompt(ref, event.target.value)}
          />
        </div>
        {props.embedded ? (
          <button type="button" onClick={() => props.embedded?.runShellCommand("ls")}>
            Run in {props.threadId}
          </button>
        ) : null}
      </section>
    );
  }
  return { default: ChatViewStub };
});

import ChatView from "../../components/ChatView";

const env = EnvironmentId.make("environment-local");
const ref = (id: string): ScopedThreadRef => scopeThreadRef(env, ThreadId.make(id));
const a = ref("thread-a");
const b = ref("thread-b");
const c = ref("thread-c");
const SIDEBAR_WIDTH = 256;

/** The main chat's workspace: its chat, and a right panel that Focus Mode gives the right gutter. */
function Workspace(props: { readonly panelOpen: boolean }) {
  const main = useSyncExternalStore(harness.subscribe, harness.getMain);
  useReportFocusRightPanel({ enabled: true, occupied: props.panelOpen, maximized: false });
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="min-w-0 flex-1" data-testid="chat-column">
        {main === null ? null : (
          <ChatView
            environmentId={main.environmentId as never}
            threadId={main.threadId as never}
            routeKind="server"
          />
        )}
      </div>
      {props.panelOpen ? <aside data-testid="right-panel" className="w-96 border-l" /> : null}
    </div>
  );
}

function App(props: { readonly panelOpen?: boolean }) {
  return (
    <FocusShell>
      <AppSidebarLayout>
        <Workspace panelOpen={props.panelOpen ?? false} />
      </AppSidebarLayout>
    </FocusShell>
  );
}

function rect(selector: string) {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`No element matches ${selector}`);
  const { left, top, width, height, right } = element.getBoundingClientRect();
  return { left, top, width, height, right };
}

const slotPane = (slot: "left" | "right") =>
  document.querySelector<HTMLElement>(`[data-jones-popout-slot="${slot}"]`);
const composer = (threadId: string) =>
  document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Message ${threadId}"]`);
const closeButtonIn = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>('button[aria-label="Close pop-out"]');
const headerIn = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>("[data-jones-popout-header]") ?? null;
const detailsToggleIn = (slot: "left" | "right") =>
  slotPane(slot)?.querySelector<HTMLElement>('button[aria-label="Toggle thread details panel"]') ??
  null;
const gutterState = () =>
  document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode");

async function setViewport(width: number) {
  await page.viewport(width, 900);
  await expect.poll(() => window.innerWidth).toBe(width);
}

function resetState() {
  localStorage.removeItem(FOCUS_MODE_PREFERENCES_KEY);
  localStorage.removeItem(FOCUS_SIDEBAR_WIDTH_STORAGE_KEY);
  localStorage.removeItem("chat_thread_sidebar_open");
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_WIDTH));
  useFocusModeSessionStore.setState({
    windowFullscreen: false,
    fullscreenOverride: null,
    activeArrangement: null,
  });
  usePopoutSlotStore.setState({ left: null, right: null });
  usePopoutThreadDetailsStore.setState({ openThreadKeyBySlot: { left: null, right: null } });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  harness.setMain(null);
  harness.navigate.mockClear();
  harness.shortcuts.length = 0;
}

async function fixture(options: {
  readonly viewport: number;
  readonly focus?: boolean;
  readonly layout?: FocusModeLayoutPreference;
}) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  resetState();
  if (options.focus === true || options.layout !== undefined) {
    writeFocusModePreferences({
      ...(options.focus === true ? { manualFocusModeEnabled: true } : {}),
      // Existing two-gutter pop-out tests use 1512px to test narrow gutters; default them to
      // centered unless a test explicitly exercises auto or left-aligned layout.
      focusModeLayout: options.layout ?? "centered",
    });
  }
  await setViewport(options.viewport);
  return {
    async [Symbol.asyncDispose]() {
      resetState();
      localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
      await page.viewport(original.width, original.height);
    },
  };
}

describe("Focus Mode gutters", () => {
  it("shows the main chat and two pop-outs as three separate panes with their own drafts", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(gutterState).toBe("active");
    await expect.poll(() => slotPane("left") !== null && slotPane("right") !== null).toBe(true);

    const left = rect('[data-focus-gutter="left"]');
    const core = rect("[data-focus-core]");
    const right = rect('[data-focus-gutter="right"]');
    // Each pane fills its gutter, less the one-pixel rule that sets it off from the chat.
    expect(rect('[data-jones-popout-slot="left"]')).toMatchObject({
      left: 0,
      right: left.right - 1,
    });
    expect(rect('[data-jones-popout-slot="right"]')).toMatchObject({
      left: right.left + 1,
      right: right.right,
    });
    expect(rect('[data-testid="chat-column"]').left).toBeGreaterThanOrEqual(core.left);
    expect(slotPane("left")!.contains(composer("thread-a"))).toBe(true);
    expect(slotPane("right")!.contains(composer("thread-b"))).toBe(true);

    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-a" }), "left draft");
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-b" }), "right draft");
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-c" }), "main draft");
    expect(composer("thread-a")?.value).toBe("left draft");
    expect(composer("thread-b")?.value).toBe("right draft");
    expect(composer("thread-c")?.value).toBe("main draft");
  });

  it("gives each pane a top bar like the main chat's, flush with the window top", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => headerIn("left") !== null && headerIn("right") !== null).toBe(true);

    const topBarHeight = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--workspace-topbar-height"),
    );
    for (const slot of ["left", "right"] as const) {
      const header = headerIn(slot)!;
      // The main chat header's theme and height, at the very top: no drag strip above it.
      expect(header.hasAttribute("data-chat-header")).toBe(true);
      expect(header.getBoundingClientRect()).toMatchObject({ top: 0, height: topBarHeight });
      expect(document.querySelector(`[data-jones-gutter-drag-strip="${slot}"]`)).toBeNull();
      // Which slot it is shows in its accessible name only.
      expect(header.getAttribute("aria-label")).toBe(
        `${slot === "left" ? "Left" : "Right"} pop-out`,
      );
      expect(header.textContent).not.toMatch(/\b(left|right)\b/i);
    }

    // The live breadcrumb and panel controls come from ChatView, covered in PopoutWorkspace.
    // While parked, the pane still names the project and thread even with no chat mounted.
    await act(async () => harness.setMain(a));
    const crumbs = [
      ...headerIn("left")!.querySelectorAll('nav[aria-label="Pop-out thread"] li'),
    ].map((item) => item.textContent?.trim());
    expect(crumbs).toEqual([expect.stringContaining("Project Alpha"), "/", "Title thread-a"]);
    expect(
      headerIn("left")!.querySelector('li[aria-current="page"] h2')?.getAttribute("aria-label"),
    ).toBe("Title thread-a");
    await act(async () => harness.setMain(b));
    expect(headerIn("right")!.querySelector("[data-jones-popout-project]")).toBeNull();
    expect(headerIn("right")!.querySelector("h2")?.textContent).toBe("Title thread-b");
  });

  it("keeps both gutters' slots across leaving and re-entering Focus Mode and a reload of the saved slots", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => slotPane("left") !== null && slotPane("right") !== null).toBe(true);
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-a" }), "left kept");

    await act(async () => writeFocusModePreferences({ manualFocusModeEnabled: false }));
    await expect.poll(gutterState).toBe("off");
    expect(document.querySelector("[data-focus-gutter]")).toBeNull();
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(a),
      right: threadSlot(b),
    });

    // A new window reads the slots back from storage.
    const saved = localStorage.getItem(POPOUT_SLOTS_STORAGE_KEY);
    expect(saved).not.toBeNull();
    await act(async () => {
      usePopoutSlotStore.setState({ left: null, right: null });
      localStorage.setItem(POPOUT_SLOTS_STORAGE_KEY, saved!);
      await usePopoutSlotStore.persist.rehydrate();
    });
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(a),
      right: threadSlot(b),
    });

    await act(async () => writeFocusModePreferences({ manualFocusModeEnabled: true }));
    await expect.poll(gutterState).toBe("active");
    await expect.poll(() => slotPane("left") !== null && slotPane("right") !== null).toBe(true);
    expect(slotPane("left")!.getAttribute("data-jones-popout-state")).toBe("live");
    expect(slotPane("right")!.getAttribute("data-jones-popout-state")).toBe("live");
    expect(composer("thread-a")?.value).toBe("left kept");
    expect(composer("thread-b")).not.toBeNull();
  });

  it("closes only the slot whose X was pressed, and the gutter goes back to empty", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => slotPane("left") !== null && slotPane("right") !== null).toBe(true);

    await userEvent.click(closeButtonIn("left")!);

    await expect.poll(() => slotPane("left")).toBeNull();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: threadSlot(b) });
    expect(slotPane("right")).not.toBeNull();
    // The gutter itself is still the shell's, with nothing in it.
    expect(document.querySelector('[data-focus-gutter="left"]')).not.toBeNull();
    expect(document.querySelector('[data-jones-popout-gutter="left"]')).toBeNull();
    expect(composer("thread-c")).not.toBeNull();
  });

  it("embeds each chat as its own pane: its own host, a background thread, and no composer handle", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect
      .poll(() => slotPane("left")?.querySelector("[data-testid=chat]") ?? null)
      .not.toBeNull();

    const chat = slotPane("left")!.querySelector("[data-testid=chat]")!;
    expect(chat.getAttribute("data-embedded")).toBe("true");
    // Its own thread is the host, never the main chat, whose right panel it must not take over.
    expect(chat.getAttribute("data-host-thread")).toBe("thread-a");
    expect(chat.getAttribute("data-background")).toBe("true");
    expect(chat.getAttribute("data-composer-handle")).toBe("none");
    expect(slotPane("left")!.hasAttribute("data-side-chat-pane")).toBe(true);
    const main = document.querySelector('[data-thread-id="thread-c"]')!;
    expect(main.getAttribute("data-embedded")).toBe("false");
    expect(main.getAttribute("data-background")).toBe("false");
  });

  it("sends a diff or shell request to the main view and leaves the slot where it is", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => slotPane("right")?.querySelector("button") ?? null).not.toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Run in thread-b" }));
    await userEvent.click(page.getByRole("button", { name: "Open in main" }));

    expect(harness.navigate).toHaveBeenCalledTimes(2);
    for (const [call] of harness.navigate.mock.calls) {
      expect(call).toMatchObject({
        to: "/$environmentId/$threadId",
        params: { environmentId: env, threadId: "thread-b" },
      });
    }
    expect(usePopoutSlotStore.getState().right).toEqual(threadSlot(b));
  });

  it("keeps the right pop-out out of the DOM while the right panel holds the gutter, and its draft", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using screen = await render(<App />, { router: "/" });
    await expect
      .poll(() => composer("thread-a") !== null && composer("thread-b") !== null)
      .toBe(true);
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-b" }), "keep this");
    const leftComposer = composer("thread-a");

    await act(async () => {
      await screen.rerender(<App panelOpen />);
    });
    await expect.poll(() => document.querySelector("[data-testid=right-panel]")).not.toBeNull();

    // Unmounted, not hidden: no chat is left running behind the panel.
    expect(slotPane("right")).toBeNull();
    expect(composer("thread-b")).toBeNull();
    expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(true);
    // The slot is still there, and so is what was typed in it.
    expect(usePopoutSlotStore.getState().right).toEqual(threadSlot(b));

    // The left gutter is not the panel's: its pane stays mounted throughout.
    expect(composer("thread-a")).toBe(leftComposer);

    await act(async () => {
      await screen.rerender(<App />);
    });
    await expect.poll(() => composer("thread-b")?.value).toBe("keep this");
    expect(slotPane("right")?.getAttribute("data-jones-popout-state")).toBe("live");
    expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(false);
    expect(composer("thread-a")).toBe(leftComposer);
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(a),
      right: threadSlot(b),
    });
  });

  it("parks a pop-out whose thread is the main chat's, and brings it back when the main chat moves", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(a);
    await using _screen = await render(<App />, { router: "/" });
    await expect
      .poll(() => slotPane("left")?.getAttribute("data-jones-popout-state"))
      .toBe("parked");

    // One composer for thread-a: the main chat's. The pop-out holds the slot without mounting one.
    expect(document.querySelectorAll('textarea[aria-label="Message thread-a"]')).toHaveLength(1);
    expect(slotPane("left")!.querySelector("[data-testid=chat]")).toBeNull();
    expect(slotPane("left")!.textContent).toContain("open in the main view");
    expect(
      slotPane("left")!
        .querySelector("[data-jones-popout-notice]")
        ?.getAttribute("data-jones-popout-notice"),
    ).toBe("parked");
    // A parked pane has no chat of its own, so no details either.
    expect(detailsToggleIn("left")).toBeNull();
    expect(slotPane("right")?.getAttribute("data-jones-popout-state")).toBe("live");
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));

    await act(async () => harness.setMain(c));
    await expect.poll(() => slotPane("left")?.getAttribute("data-jones-popout-state")).toBe("live");
    expect(composer("thread-a")).not.toBeNull();

    // The parked pane can still be closed.
    await act(async () => harness.setMain(a));
    await expect
      .poll(() => slotPane("left")?.getAttribute("data-jones-popout-state"))
      .toBe("parked");
    await userEvent.click(closeButtonIn("left")!);
    expect(usePopoutSlotStore.getState().left).toBeNull();
  });

  it("parks a gutter when its thread is open in a desktop pop-out window and brings it back on demand", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    onTestFinished(() => {
      useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
    });
    const closeWindow = vi.fn();
    const stopMirroringStyles = vi.fn();
    const fakePopout = {
      key: scopedThreadKey(a),
      name: "t3-thread-popout:browser-test",
      threadRef: a,
      window: { close: closeWindow } as unknown as Window,
      chat: document.createElement("div"),
      popups: document.createElement("div"),
      ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
      stopMirroringStyles,
    } satisfies ThreadPopout;

    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    useThreadPopoutStore.setState({ popouts: [fakePopout], citations: {}, workingKey: null });
    await using _screen = await render(<App />, { router: "/" });

    await expect
      .poll(() =>
        slotPane("left")
          ?.querySelector("[data-jones-popout-notice]")
          ?.getAttribute("data-jones-popout-notice"),
      )
      .toBe("windowed");
    expect(slotPane("left")!.getAttribute("data-jones-popout-state")).toBe("parked");
    expect(slotPane("left")!.querySelector("[data-testid=chat]")).toBeNull();
    expect(slotPane("left")!.textContent).toContain("This thread is in its own window");
    expect(slotPane("right")?.getAttribute("data-jones-popout-state")).toBe("live");

    await userEvent.click(
      page.elementLocator(slotPane("left")!).getByRole("button", { name: "Bring back here" }),
    );
    expect(closeWindow).toHaveBeenCalledTimes(1);
    expect(stopMirroringStyles).toHaveBeenCalledTimes(1);
    await expect.poll(() => slotPane("left")?.getAttribute("data-jones-popout-state")).toBe("live");
    expect(composer("thread-a")).not.toBeNull();
  });

  it("says so when a pop-out's thread is gone, and still lets it be closed", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", ref("ghost"));
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => slotPane("left")?.textContent ?? "").toContain("no longer there");

    expect(slotPane("left")!.querySelector("[data-testid=chat]")).toBeNull();
    expect(slotPane("left")!.querySelector('button[aria-label="Open in main"]')).toBeNull();
    expect(detailsToggleIn("left")).toBeNull();

    // A centred statement filling the pane below its header, which still takes a dropped thread.
    const notice = slotPane("left")!.querySelector<HTMLElement>("[data-jones-popout-notice]")!;
    expect(notice.getAttribute("data-jones-popout-notice")).toBe("missing");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.getAttribute("data-jones-pane-drop")).toBe("swap");
    expect(notice.textContent).toContain("Thread not found");
    expect(notice.textContent).toContain("Drag a thread here to swap it in");
    const area = notice.getBoundingClientRect();
    const content = notice.firstElementChild!.getBoundingClientRect();
    expect(area.top).toBe(headerIn("left")!.getBoundingClientRect().bottom);
    expect(area.bottom).toBe(slotPane("left")!.getBoundingClientRect().bottom);
    expect(Math.abs(content.left + content.right - (area.left + area.right)) / 2).toBeLessThan(1);
    expect(Math.abs(content.top + content.bottom - (area.top + area.bottom)) / 2).toBeLessThan(1);
    await userEvent.click(closeButtonIn("left")!);
    expect(usePopoutSlotStore.getState().left).toBeNull();
  });

  it("restores a saved slot after a reload", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    const saved = localStorage.getItem("jones:popout-threads:v1");
    usePopoutSlotStore.setState({ left: null, right: null });
    localStorage.setItem("jones:popout-threads:v1", saved!);
    await usePopoutSlotStore.persist.rehydrate();
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });

    await expect.poll(() => composer("thread-a")).not.toBeNull();
  });
});

describe("outside Focus Mode", () => {
  const dock = () => document.querySelector<HTMLElement>("[data-jones-popout-dock]");
  const anySlotPane = () => document.querySelector<HTMLElement>("[data-jones-popout-slot]");

  it("renders the plain standard UI with no dock or right-edge inset when slots are occupied", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => composer("thread-c")).not.toBeNull();

    expect(gutterState()).toBe("off");
    expect(dock()).toBeNull();
    expect(anySlotPane()).toBeNull();
    expect(composer("thread-a")).toBeNull();
    expect(composer("thread-b")).toBeNull();
    expect(document.documentElement.style.getPropertyValue(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    // The main chat fills the space beside the sidebar without any right-edge dock column.
    expect(rect('[data-testid="chat-column"]')).toMatchObject({
      width: 1512 - SIDEBAR_WIDTH,
      right: 1512,
    });

    // Both slots stay persisted in the store and localStorage.
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));
    expect(usePopoutSlotStore.getState().right).toEqual(threadSlot(b));
    const stored = JSON.parse(localStorage.getItem(POPOUT_SLOTS_STORAGE_KEY) ?? "null") as {
      readonly state?: { readonly left?: unknown; readonly right?: unknown };
    } | null;
    expect(stored?.state).toEqual({ left: threadSlot(a), right: threadSlot(b) });
  });

  it("hides both gutters when leaving Focus Mode, keeps slots persisted, and restores them on re-entry", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(gutterState).toBe("active");
    await expect.poll(() => composer("thread-a")).not.toBeNull();
    await expect.poll(() => composer("thread-b")).not.toBeNull();
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-a" }), "left draft");
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-b" }), "right draft");

    // Leaving Focus Mode returns the plain standard UI without mounting a windowed dock.
    await act(async () =>
      writeFocusModePreferences({ manualFocusModeEnabled: false, focusModeLayout: "centered" }),
    );
    await expect.poll(gutterState).toBe("off");
    expect(dock()).toBeNull();
    expect(anySlotPane()).toBeNull();
    expect(composer("thread-a")).toBeNull();
    expect(composer("thread-b")).toBeNull();
    expect(document.documentElement.style.getPropertyValue(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));
    expect(usePopoutSlotStore.getState().right).toEqual(threadSlot(b));

    // Re-entering Focus Mode restores both gutter panes and their drafts.
    await act(async () =>
      writeFocusModePreferences({ manualFocusModeEnabled: true, focusModeLayout: "centered" }),
    );
    await expect.poll(gutterState).toBe("active");
    await expect.poll(() => composer("thread-a")?.value).toBe("left draft");
    await expect.poll(() => composer("thread-b")?.value).toBe("right draft");
    expect(slotPane("left")).not.toBeNull();
    expect(slotPane("right")).not.toBeNull();
    expect(dock()).toBeNull();
  });
});

describe("shortcuts with several panes", () => {
  it("runs a composer chord in the pane that has focus and no other", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using screen = await render(<App />, { router: "/" });
    await expect
      .poll(() => composer("thread-a") !== null && composer("thread-b") !== null)
      .toBe(true);

    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-a" }));
    await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-b" }));
    await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-c" }));
    await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

    expect(harness.shortcuts).toEqual(["model:thread-a", "model:thread-b", "model:thread-c"]);
  });

  it("never runs the main chat's stop command from a pop-out", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    harness.setMain(c);
    await using screen = await render(<App />, { router: "/" });
    await expect.poll(() => composer("thread-a")).not.toBeNull();

    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-a" }));
    await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
    expect(harness.shortcuts).toEqual([]);

    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-c" }));
    await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
    expect(harness.shortcuts).toEqual(["stop:thread-c"]);
  });
});

describe("command palette items", () => {
  function Items(props: { readonly active: ScopedThreadRef | null }) {
    const items = usePopoutCommandPaletteItems(props.active);
    return (
      <ul>
        {items.map((item) => (
          <li key={item.value}>
            <button type="button" onClick={() => void item.run()}>
              {item.title}
            </button>
          </li>
        ))}
      </ul>
    );
  }
  const titles = () =>
    [...document.querySelectorAll("li button")].map((button) => button.textContent);

  it("offers to pop the open thread out to either gutter, and to close an occupied one", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    await using _screen = await render(<Items active={a} />, { router: "/" });
    await expect
      .poll(titles)
      .toEqual(["Open current thread in Left Gutter", "Open current thread in Right Gutter"]);

    await userEvent.click(page.getByRole("button", { name: "Open current thread in Left Gutter" }));
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));
    await expect.poll(titles).toEqual(["Open current thread in Right Gutter", "Close Left Gutter"]);

    await userEvent.click(page.getByRole("button", { name: "Close Left Gutter" }));
    expect(usePopoutSlotStore.getState().left).toBeNull();
  });

  it("offers only the close rows with no thread open", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    await using _screen = await render(<Items active={null} />, { router: "/" });
    await expect.poll(titles).toEqual(["Close Right Gutter"]);
  });

  it("offers only right-gutter commands when left-aligned Focus Mode is active", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    setActiveFocusArrangement("left-aligned");
    usePopoutSlotStore.getState().openThreadInSlot("left", b);
    await using _screen = await render(<Items active={a} />, { router: "/" });
    await expect.poll(titles).toEqual(["Open current thread in Right Gutter"]);

    await userEvent.click(
      page.getByRole("button", { name: "Open current thread in Right Gutter" }),
    );
    await expect.poll(titles).toEqual(["Close Right Gutter"]);
  });
});

describe("left-aligned Focus Mode single gutter", () => {
  it("mounts only the right pop-out and keeps a stored left pop-out dormant at laptop widths", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true, layout: "auto" });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });

    await expect.poll(gutterState).toBe("active");
    await expect.poll(() => slotPane("right")).not.toBeNull();
    expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
    expect(slotPane("left")).toBeNull();
    expect(composer("thread-a")).toBeNull();
    expect(slotPane("right")!.contains(composer("thread-b"))).toBe(true);
  });
});

describe("transcript update hold", () => {
  const holdPaneThread: ScopedThreadRef = {
    environmentId: EnvironmentId.make("hold-env"),
    threadId: ThreadId.make("pane-thread"),
  };
  const holdOtherThread: ScopedThreadRef = {
    environmentId: EnvironmentId.make("hold-env"),
    threadId: ThreadId.make("side-thread"),
  };

  function holdHarness(initial: string | null = "first", reader: ScopedThreadRef = holdPaneThread) {
    const registry = AtomRegistry.make();
    onTestFinished(() => registry.dispose());
    const text = Atom.make<string | null>(initial).pipe(Atom.keepAlive);
    const renders = { count: 0 };
    const probe = () => (
      <Profiler id="hold-probe" onRender={() => (renders.count += 1)}>
        <Probe />
      </Profiler>
    );
    function Probe() {
      return <p data-testid="value">{useHoldableAtomValue(text, reader) ?? "loading"}</p>;
    }
    /** `undefined` renders outside any pane, as the main chat does. */
    const ui = (held: boolean | undefined) => (
      <RegistryContext.Provider value={registry}>
        {held === undefined ? (
          probe()
        ) : (
          <ThreadUpdatesHeldContext value={held ? scopedThreadKey(holdPaneThread) : null}>
            {probe()}
          </ThreadUpdatesHeldContext>
        )}
      </RegistryContext.Provider>
    );
    return { registry, text, renders, ui };
  }

  it("follows the atom outside a holding pane, as the main chat does", async () => {
    const { registry, text, ui } = holdHarness();
    await using screen = await render(ui(undefined), { router: false });
    const value = screen.getByTestId("value");
    await expect.element(value).toHaveTextContent("first");

    await act(() => registry.set(text, "second"));
    await expect.element(value).toHaveTextContent("second");
  });

  it("holds without re-rendering, then catches up in one update on release", async () => {
    const { registry, text, renders, ui } = holdHarness();
    await using screen = await render(ui(false), { router: false });
    const value = screen.getByTestId("value");
    await expect.element(value).toHaveTextContent("first");

    await screen.rerender(ui(true));
    await expect.element(value).toHaveTextContent("first");
    const rendersWhenHeld = renders.count;

    await act(() => registry.set(text, "streamed 1"));
    await act(() => registry.set(text, "streamed 2"));
    await act(() => registry.set(text, "final"));
    expect(renders.count).toBe(rendersWhenHeld);
    await expect.element(value).toHaveTextContent("first");

    await screen.rerender(ui(false));
    await expect.element(value).toHaveTextContent("final");

    await act(() => registry.set(text, "live again"));
    await expect.element(value).toHaveTextContent("live again");
  });

  it("shows the current value when it mounts already held, then holds it", async () => {
    const { registry, text, ui } = holdHarness();
    registry.set(text, "before mount");
    await using screen = await render(ui(true), { router: false });
    const value = screen.getByTestId("value");
    await expect.element(value).toHaveTextContent("before mount");

    await act(() => registry.set(text, "after mount"));
    await expect.element(value).toHaveTextContent("before mount");
  });

  it("never holds a read that has not loaded, so the thread appears when it arrives", async () => {
    const { registry, text, ui } = holdHarness(null);
    await using screen = await render(ui(true), { router: false });
    const value = screen.getByTestId("value");
    await expect.element(value).toHaveTextContent("loading");

    await act(() => registry.set(text, "loaded"));
    await expect.element(value).toHaveTextContent("loaded");

    await act(() => registry.set(text, "streamed"));
    await expect.element(value).toHaveTextContent("loaded");
  });

  it("keeps another thread shown inside the pane live", async () => {
    const { registry, text, ui } = holdHarness("first", holdOtherThread);
    await using screen = await render(ui(true), { router: false });
    const value = screen.getByTestId("value");

    await act(() => registry.set(text, "side thread update"));
    await expect.element(value).toHaveTextContent("side thread update");
  });
});
