/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { SideChatThreadDetails } from "../../lib/sideChatPane";
import { useRightPanelStore } from "../../rightPanelStore";
import { act, render } from "../../../test/render";
import { useReportFocusRightPanel } from "../focusMode/FocusModeLayoutContext";
import { FocusShell } from "../focusMode/FocusShell";
import {
  FOCUS_MODE_PREFERENCES_KEY,
  writeFocusModePreferences,
} from "../focusMode/focusModePreferences";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import { POPOUT_SLOTS_STORAGE_KEY, usePopoutSlotStore } from "./popoutSlotStore";
import { threadSlot } from "./popoutSlots";
import { usePopoutThreadDetailsStore } from "./popoutThreadDetails";
import { usePopoutCommandPaletteItems } from "./usePopoutCommandPaletteItems";
import { setDockedMainOutletWidth, usePopoutAwareSheetPreference } from "./windowedDockLayout";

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
  const { ThreadDetailsCard } = await import("../../components/chat/ThreadDetailsCard");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");

  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
    { key: "ctrl+shift+x", command: "thread.stop", when: "!terminalFocus" },
    { key: "ctrl+shift+b", command: "threadPanel.toggle", when: "!terminalFocus" },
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
      threadDetails?: SideChatThreadDetails;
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
        // As the real chat does: an embedded chat toggles the details its host gives it.
        ...(props.embedded
          ? {
              "threadPanel.toggle": () => {
                const details = props.embedded?.threadDetails;
                if (!details) return false;
                details.onOpenChange(!details.open);
              },
            }
          : {}),
      },
      fallback: () => undefined,
    });
    const details = props.embedded?.threadDetails;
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
        {details ? (
          <ThreadDetailsCard
            threadRef={ref}
            anchor={details.anchor}
            handle={details.handle}
            controlled={details}
            contentKey="stub"
          >
            {() => <p data-testid="details-content">Details of {props.threadId}</p>}
          </ThreadDetailsCard>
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
const detailsPopup = () => document.querySelector<HTMLElement>("[data-side-chat-details]");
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
  useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  usePopoutSlotStore.setState({ left: null, right: null });
  usePopoutThreadDetailsStore.setState({ openThreadKeyBySlot: { left: null, right: null } });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  harness.setMain(null);
  harness.navigate.mockClear();
  harness.shortcuts.length = 0;
  setDockedMainOutletWidth(null);
}

async function fixture(options: { readonly viewport: number; readonly focus?: boolean }) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  resetState();
  if (options.focus === true) writeFocusModePreferences({ manualFocusModeEnabled: true });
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
    expect(slotPane("left")!.textContent).toContain("Title thread-a");
    expect(slotPane("right")!.textContent).toContain("Title thread-b");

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

    // The breadcrumb reads as the main chat's: the project, a separator, then the thread's title.
    const crumbs = [
      ...headerIn("left")!.querySelectorAll('nav[aria-label="Pop-out thread"] li'),
    ].map((item) => item.textContent?.trim());
    expect(crumbs).toEqual([expect.stringContaining("Project Alpha"), "/", "Title thread-a"]);
    expect(
      headerIn("left")!.querySelector('li[aria-current="page"] h2')?.getAttribute("aria-label"),
    ).toBe("Title thread-a");
    // A thread with no loaded project shows its title alone.
    expect(headerIn("right")!.querySelector("[data-jones-popout-project]")).toBeNull();

    // Ghost toolbar controls of one size, with the app's own icons.
    const controls = [
      detailsToggleIn("left")!,
      slotPane("left")!.querySelector<HTMLElement>('button[aria-label="Open in main"]')!,
      closeButtonIn("left")!,
    ];
    const sizes = controls.map((control) => {
      const box = control.getBoundingClientRect();
      return `${box.width}x${box.height}`;
    });
    expect(new Set(sizes).size).toBe(1);
    expect(controls[0]!.querySelector('svg[class*="lucide-square-menu"]')).not.toBeNull();
    expect(controls[1]!.querySelector('svg[class*="lucide-external-link"]')).not.toBeNull();
    expect(controls[2]!.querySelector('svg[class*="lucide-x"]')).not.toBeNull();
  });

  it("opens a pane's own Thread Details from its header, leaving the main view's alone", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => detailsToggleIn("left")).not.toBeNull();
    const mainDetails = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;

    await userEvent.click(detailsToggleIn("left")!);
    await expect.poll(() => detailsPopup()?.textContent ?? "").toContain("Details of thread-a");
    expect(detailsToggleIn("left")!.getAttribute("aria-pressed")).toBe("true");
    expect(detailsToggleIn("right")!.getAttribute("aria-pressed")).toBe("false");
    // It hangs below the pane's own header, inside the pane's width.
    const popup = detailsPopup()!.getBoundingClientRect();
    const header = headerIn("left")!.getBoundingClientRect();
    expect(popup.top).toBeGreaterThanOrEqual(header.bottom);
    expect(popup.left).toBeGreaterThanOrEqual(header.left);
    expect(popup.right).toBeLessThanOrEqual(header.right);
    expect(useRightPanelStore.getState().threadPanelVisibilityByThreadKey).toBe(mainDetails);

    await userEvent.click(detailsToggleIn("left")!);
    await expect.poll(detailsPopup).toBeNull();
    expect(detailsToggleIn("left")!.getAttribute("aria-pressed")).toBe("false");
    expect(useRightPanelStore.getState().threadPanelVisibilityByThreadKey).toBe(mainDetails);
  });

  it("toggles only the focused pane's Thread Details with the thread panel shortcut", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using screen = await render(<App />, { router: "/" });
    await expect
      .poll(() => composer("thread-a") !== null && composer("thread-b") !== null)
      .toBe(true);
    const mainDetails = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;

    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-b" }));
    await userEvent.keyboard("{Control>}{Shift>}B{/Shift}{/Control}");
    await expect.poll(() => detailsPopup()?.textContent ?? "").toContain("Details of thread-b");
    expect(detailsToggleIn("left")!.getAttribute("aria-pressed")).toBe("false");

    // The popover portals out of the pane, and the shortcut still closes it from inside.
    await expect.poll(() => detailsPopup()?.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Control>}{Shift>}B{/Shift}{/Control}");
    await expect.poll(detailsPopup).toBeNull();

    // The main chat's shortcut never reaches a pane's details.
    await userEvent.click(screen.getByRole("textbox", { name: "Message thread-c" }));
    await userEvent.keyboard("{Control>}{Shift>}B{/Shift}{/Control}");
    expect(detailsPopup()).toBeNull();
    expect(useRightPanelStore.getState().threadPanelVisibilityByThreadKey).toBe(mainDetails);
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

describe("windowed dock", () => {
  const dock = () => document.querySelector<HTMLElement>("[data-jones-popout-dock]");

  it("docks a column beside the chat, within the room the sidebar leaves", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(dock).not.toBeNull();

    expect(gutterState()).toBe("off");
    expect(rect("[data-jones-popout-dock]")).toMatchObject({ width: 420, right: 1512 });
    // The main chat keeps its minimum beside the sidebar and the dock.
    expect(rect('[data-testid="chat-column"]').width).toBeGreaterThanOrEqual(640);
    expect(rect('[data-testid="chat-column"]').right).toBeLessThanOrEqual(
      rect("[data-jones-popout-dock]").left,
    );
    expect(composer("thread-b")).not.toBeNull();
    // A single slot needs no switcher; its own header closes it.
    expect(document.querySelector("[data-jones-popout-switcher]")).toBeNull();
    await userEvent.click(closeButtonIn("right")!);
    await expect.poll(dock).toBeNull();
    expect(usePopoutSlotStore.getState().right).toBeNull();
  });

  it("switches between two slots with icon toggles in the pane's top bar, and closes the one shown", async () => {
    await using _fixture = await fixture({ viewport: 1512 });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(dock).not.toBeNull();

    expect(slotPane("left")).not.toBeNull();
    expect(slotPane("right")).toBeNull();
    // The switcher sits in the pane's top bar, which still reads no slot name.
    const switcher = document.querySelector("[data-jones-popout-switcher]");
    expect(headerIn("left")!.contains(switcher)).toBe(true);
    expect(headerIn("left")!.textContent).not.toMatch(/\b(left|right)\b/i);
    expect(
      page
        .getByRole("button", { name: "Left pop-out", exact: true })
        .element()
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await userEvent.fill(page.getByRole("textbox", { name: "Message thread-a" }), "kept");

    await userEvent.click(page.getByRole("button", { name: "Right pop-out", exact: true }));
    await expect.poll(() => slotPane("right")).not.toBeNull();
    expect(composer("thread-b")).not.toBeNull();

    // Closing the slot shown leaves the other docked, with its draft.
    await userEvent.click(closeButtonIn("right")!);
    await expect.poll(() => usePopoutSlotStore.getState().right).toBeNull();
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));
    expect(dock()).not.toBeNull();
    await expect.poll(() => composer("thread-a")?.value).toBe("kept");
    expect(document.querySelector("[data-jones-popout-switcher]")).toBeNull();
  });

  it("stays closed, keeping its slots, when the window cannot hold it", async () => {
    await using _fixture = await fixture({ viewport: 1100 });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(() => composer("thread-c")).not.toBeNull();

    expect(dock()).toBeNull();
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));

    await setViewport(1512);
    await expect.poll(dock).not.toBeNull();
  });

  it("is not there in Focus Mode, which has its gutters, or while the slot's thread is the main chat's", async () => {
    await using _fixture = await fixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    harness.setMain(c);
    await using _screen = await render(<App />, { router: "/" });
    await expect.poll(gutterState).toBe("active");
    expect(dock()).toBeNull();

    await act(async () => writeFocusModePreferences({ manualFocusModeEnabled: false }));
    await expect.poll(gutterState).toBe("off");
    await expect.poll(dock).not.toBeNull();

    await act(async () => harness.setMain(a));
    await expect.poll(dock).toBeNull();
    expect(usePopoutSlotStore.getState().left).toEqual(threadSlot(a));
    expect(document.querySelectorAll('textarea[aria-label="Message thread-a"]')).toHaveLength(1);
  });

  function SheetProbe() {
    return <output data-testid="sheet">{String(usePopoutAwareSheetPreference(false))}</output>;
  }

  it("turns the right panel into a sheet when the open dock leaves it too little room", async () => {
    await using _fixture = await fixture({ viewport: 1300 });
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    harness.setMain(c);
    await using _screen = await render(
      <AppSidebarLayout>
        <SheetProbe />
      </AppSidebarLayout>,
      { router: "/" },
    );
    await expect.poll(dock).not.toBeNull();
    // 1300 wide has an inline panel on its own, but not beside a 404px dock.
    expect(rect("[data-jones-popout-dock]").width).toBe(404);
    await expect
      .poll(() => document.querySelector("[data-testid=sheet]")?.textContent)
      .toBe("true");

    await setViewport(1920);
    await expect
      .poll(() => document.querySelector("[data-testid=sheet]")?.textContent)
      .toBe("false");

    await setViewport(1512);
    await expect
      .poll(() => document.querySelector("[data-testid=sheet]")?.textContent)
      .toBe("true");

    await userEvent.click(closeButtonIn("right")!);
    await expect.poll(dock).toBeNull();
    expect(document.querySelector("[data-testid=sheet]")?.textContent).toBe("false");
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
});
