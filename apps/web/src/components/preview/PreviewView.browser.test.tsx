import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import {
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
} from "@t3tools/contracts/preview";
import * as Cause from "effect/Cause";
import { type ComponentProps, useImperativeHandle, type Ref } from "react";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

import type { PreviewableServer } from "./useDiscoveredLocalServers";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: vi.fn(),
  readPreparedConnection: vi.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  readEnvironmentScope: vi.fn((_environmentId?: unknown, _scope?: unknown) => true),
  setAnnotationSendEnabled: vi.fn(async (_tabId: string, _enabled: boolean): Promise<void> => {}),
  cancelPickElement: vi.fn(async (_tabId: string) => undefined),
  openPictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  pickElement: vi.fn(),
  addPreviewAnnotation: vi.fn(),
  addImage: vi.fn(),
  pictureInPicture: false,
  showEmptyState: false,
  idleServerTab: false,
  idleDesktopTab: false,
  idleDesktopOverlay: false,
  loading: false,
  nativeServerTab: false,
  streamedServerTab: false,
  crashed: false,
  reload: vi.fn(async () => true),
  endOnStream: vi.fn(() => false),
  surface: vi.fn<(props: { onControl: (control: PreviewStreamControl) => void }) => void>(),
  privateSignIn: false,
  tabId: "tab-1",
  setPrivateSignIn: vi.fn(),
  serverEpoch: null as string | null,
  servers: [] as PreviewableServer[],
  recordingTabIds: new Set<string>(),
  recordingRuntimeTabId: null as string | null,
  recordVisitForThread: vi.fn(),
  captureScreenshot: vi.fn(),
  stopBrowserRecording: vi.fn(),
  readArtifact: vi.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
}));

const STUB_BROWSER_DEFAULTS = {
  viewport: FILL_PREVIEW_VIEWPORT,
  zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
  appearance: DEFAULT_PREVIEW_APPEARANCE,
  autoShowFloatingPreview: true,
  profiles: BUILT_IN_BROWSER_PROFILES,
  profileId: DEFAULT_BROWSER_PROFILE_ID,
};

// The desktop bridge only exists inside Electron; the view reads it once at import.
vi.mock(import("./previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    navigate: mocks.navigate,
    pickElement: mocks.pickElement,
    captureScreenshot: mocks.captureScreenshot,
    readArtifact: mocks.readArtifact,
    revealArtifact: vi.fn(async () => undefined),
    annotationVoice: { onEvent: () => () => {}, update: async () => {} },
    setAnnotationSendEnabled: mocks.setAnnotationSendEnabled,
    cancelPickElement: mocks.cancelPickElement,
    refresh: vi.fn(async () => undefined),
    goBack: vi.fn(async () => undefined),
    goForward: vi.fn(async () => undefined),
    hardReload: vi.fn(async () => undefined),
    openDevTools: vi.fn(async () => undefined),
    setColorScheme: vi.fn(async () => undefined),
    zoomIn: vi.fn(async () => undefined),
    zoomOut: vi.fn(async () => undefined),
    resetZoom: vi.fn(async () => undefined),
    clearCookies: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
    findInPage: vi.fn(async () => undefined),
    stopFindInPage: vi.fn(async () => undefined),
    onFindResult: vi.fn(() => () => undefined),
  } as never,
}));
vi.mock(import("~/browserHistoryStore"), async (original) => ({
  ...(await original()),
  recordVisitForThread: mocks.recordVisitForThread,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readPreparedConnection: mocks.readPreparedConnection as never,
  readEnvironmentScope: mocks.readEnvironmentScope,
  useEnvironmentScope: mocks.readEnvironmentScope,
}));
vi.mock(import("~/browser/browserDefaults"), async (original) => ({
  ...(await original()),
  useBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  getBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
}));
vi.mock(import("~/previewStateStore"), async (original) => ({
  ...(await original()),
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  useThreadPreviewState: (() => ({
    activeTabId: "tab-1",
    serverEpoch: mocks.serverEpoch,
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        navStatus: mocks.idleDesktopOverlay
          ? { _tag: "Idle" }
          : { _tag: "Success", url: "http://example.com/", title: "Example" },
        canGoBack: false,
        canGoForward: false,
        loading: mocks.loading,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        audioMuted: false,
        audible: false,
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : mocks.idleServerTab || mocks.idleDesktopTab
        ? {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.idleDesktopTab ? "desktop" : "server",
              navStatus: { _tag: "Idle" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          }
        : {
            [mocks.tabId]: {
              threadId: "thread-1",
              tabId: mocks.tabId,
              runtime: mocks.nativeServerTab || mocks.streamedServerTab ? "server" : "desktop",
              navStatus: mocks.crashed
                ? {
                    _tag: "LoadFailed",
                    url: "http://example.com/",
                    code: -2,
                    description: "ERR_FAILED",
                  }
                : { _tag: "Success", url: "http://example.com/", title: "Example" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
              ...(mocks.privateSignIn ? { privateSignIn: true } : {}),
            },
          },
  })) as never,
}));
vi.mock(import("~/connection/catalog"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[EnvironmentId.make("environment-1"), { target: { label: "WSL" } }]]),
  });
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogValueAtom as never,
    },
  };
});
// Jones: only a server that says so can make a tab private.
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const config = Atom.make({
    environment: { platform: {}, capabilities: { previewPrivateSignIn: true } },
  });
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: never, options: never) => {
      const run = actual.useAtomCommand(command, options);
      return options === "private sign-in" ? mocks.setPrivateSignIn : run;
    }) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
  usePrimaryEnvironmentId: () => null,
}));
vi.mock(import("~/browser/browserRecording"), async (original) => ({
  ...(await original()),
  findActiveBrowserRecordingRuntimeTabId: () => mocks.recordingRuntimeTabId,
  useActiveBrowserRecordingTabIds: () => mocks.recordingTabIds,
  stopBrowserRecording: mocks.stopBrowserRecording,
}));
vi.mock(import("./useDiscoveredLocalServers"), async (original) => ({
  ...(await original()),
  useDiscoveredLocalServers: () => mocks.servers,
}));
vi.mock(import("./usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => {},
}));

// Capture toasts belong to the capture's thread and only render while it is open.
vi.mock(import("~/hooks/useThreadRouteTarget"), async (original) => ({
  ...(await original()),
  useThreadRouteTarget: () => ({
    kind: "server" as const,
    threadRef: { environmentId: "environment-1", threadId: "thread-1" } as never,
  }),
}));

vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  useRendersServerTabNatively: () => mocks.nativeServerTab,
}));

vi.mock(import("~/browser/browserViewportActions"), { spy: true });
// Supply the stream handle and control events without opening a real socket.
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: function Surface(props: {
    className?: string;
    ref: Ref<{ reload: typeof mocks.reload; endPrivateSignIn: typeof mocks.endOnStream }>;
    onControl: (control: PreviewStreamControl) => void;
  }) {
    useImperativeHandle(
      props.ref,
      () => ({ reload: mocks.reload, endPrivateSignIn: mocks.endOnStream }),
      [],
    );
    mocks.surface(props);
    return <div data-testid="server-browser-surface" className={props.className} />;
  } as never,
}));

import { useComposerDraftStore } from "~/composerDraftStore";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { PreviewView } from "./PreviewView";
import { ToastProvider } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";
import {
  shouldPasteToFocusComposer,
  shouldTypeToFocusComposer,
} from "../chat/composerFocusRedirect";
import type { ChatComposerHandle } from "../chat/ChatComposer";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const TEST_RUNTIME_TAB_ID = previewRuntimeTabId(TEST_THREAD_REF, null, "tab-1");

function view(onSendAnnotation?: ComponentProps<typeof PreviewView>["onSendAnnotation"]) {
  return (
    <PreviewView
      threadRef={TEST_THREAD_REF}
      tabId={mocks.tabId}
      visible
      {...(onSendAnnotation ? { onSendAnnotation } : {})}
    />
  );
}

// The mocked modules and stores are shared by the whole file, so every test starts by
// resetting them.
function setup() {
  vi.clearAllMocks();
  mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
  mocks.setAnnotationSendEnabled.mockReset().mockResolvedValue(undefined);
  mocks.pickElement.mockReset();
  mocks.pictureInPicture = false;
  mocks.showEmptyState = false;
  mocks.idleServerTab = false;
  mocks.idleDesktopTab = false;
  mocks.idleDesktopOverlay = false;
  mocks.loading = false;
  mocks.nativeServerTab = false;
  mocks.streamedServerTab = false;
  mocks.crashed = false;
  mocks.privateSignIn = false;
  mocks.tabId = "tab-1";
  mocks.serverEpoch = null;
  mocks.servers = [];
  mocks.recordingTabIds = new Set();
  mocks.recordingRuntimeTabId = null;
  useComposerDraftStore.setState({
    addPreviewAnnotation: mocks.addPreviewAnnotation,
    addImage: mocks.addImage,
  });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useBrowserPointerStore.setState({ byTabId: {} });
}

describe("PreviewView", () => {
  const savedCapture = (kind: "screenshot" | "recording", sizeBytes = 3) => {
    const artifact =
      kind === "screenshot"
        ? { id: "shot", path: "/artifacts/shot.png", mimeType: "image/png", sizeBytes }
        : { id: "clip", path: "/artifacts/clip.webm", mimeType: "video/webm", sizeBytes };
    if (kind === "recording") {
      mocks.recordingRuntimeTabId = TEST_RUNTIME_TAB_ID;
      mocks.stopBrowserRecording.mockResolvedValue(artifact);
    } else {
      mocks.captureScreenshot.mockResolvedValue(artifact);
    }
    return artifact;
  };

  const renderWithComposer = (handle: Partial<ChatComposerHandle>) =>
    render(
      <ComposerHandleContext value={{ current: handle as ChatComposerHandle }}>
        <ToastProvider timeout={0}>{view()}</ToastProvider>
      </ComposerHandleContext>,
    );

  it.each([
    { kind: "screenshot", capture: "Capture screenshot", saved: "Screenshot saved" },
  ] as const)("stages a saved $kind in its chat from Attach to chat", async (capture) => {
    setup();
    const artifact = savedCapture(capture.kind);
    const attachFilesToThread = vi.fn(async (_threadRef: unknown, _files: File[]) => true);
    const attachmentLimitFor = vi.fn(() => ({ maxBytes: 1024, indirectRoute: null }));
    await using _screen = await renderWithComposer({ attachFilesToThread, attachmentLimitFor });
    await userEvent.click(page.getByRole("button", { name: capture.capture }));
    await expect.element(page.getByText(capture.saved)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy image" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));

    await vi.waitFor(() => expect(attachFilesToThread).toHaveBeenCalledOnce());
    expect(attachmentLimitFor).toHaveBeenCalledWith(TEST_THREAD_REF, {
      name: artifact.path.slice(11),
      type: artifact.mimeType,
    });
    expect(mocks.readArtifact).toHaveBeenCalledWith(artifact.id, 1024);
    const [threadRef, [file]] = attachFilesToThread.mock.calls[0]!;
    expect(threadRef).toBe(TEST_THREAD_REF);
    expect(file).toMatchObject({ name: artifact.path.slice(11), type: artifact.mimeType, size: 3 });

    attachmentLimitFor.mockReturnValue(null as never);
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
    await expect
      .element(page.getByText("Open the chat this capture came from and try again."))
      .toBeVisible();
    expect(mocks.readArtifact).toHaveBeenCalledOnce();
  });

  it("disables Float preview over chat on an idle server tab until a page loads", async () => {
    setup();
    mocks.idleServerTab = true;
    await using screen = await render(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeDisabled();

    mocks.idleServerTab = false;
    mocks.streamedServerTab = true;
    await screen.rerender(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeEnabled();
  });

  it("routes both reload buttons through the stream and explains protected actions", async () => {
    setup();
    mocks.streamedServerTab = mocks.crashed = true;
    await using screen = await render(<div style={{ display: "flex", height: 560 }}>{view()}</div>);
    const control = (controller: PreviewStreamControl["controller"], canOperate = true) =>
      act(() =>
        mocks.surface.mock.calls
          .at(-1)![0]
          .onControl({ controller, canOperate, generation: 1, dialog: null }),
      );
    const reload = screen.getByRole("button", { name: "Reload", exact: true });
    const refresh = screen.getByRole("button", { name: "Refresh", exact: true });
    await control("agent");
    await userEvent.click(reload);
    await userEvent.click(refresh);
    expect(mocks.reload).toHaveBeenCalledTimes(2);
    await userEvent.click(page.getByRole("button", { name: "Preview menu" }));
    for (const name of ["Hard reload", "Clear cookies"]) {
      await expect
        .element(page.getByRole("menuitem", { name }))
        .toHaveAttribute("aria-disabled", "true");
    }
    await userEvent.keyboard("{Escape}");
    await control("another-viewer");
    for (const button of [reload, refresh]) {
      await expect.element(button).toHaveAttribute("aria-disabled", "true");
      await expect
        .element(button)
        .toHaveAttribute("aria-description", "Another viewer has control.");
      (button.element() as HTMLButtonElement).click();
    }
    await control("unclaimed", false);
    await expect.element(reload).toHaveAttribute("aria-description", "This browser is read-only.");
    expect(mocks.reload).toHaveBeenCalledTimes(2);
  });

  it("ends a private sign-in over the ordered stream without a concurrent RPC", async () => {
    setup();
    mocks.streamedServerTab = mocks.privateSignIn = true;
    mocks.endOnStream.mockReturnValueOnce(true);
    await using screen = await render(view());
    await userEvent.click(screen.getByRole("button", { name: "End private sign-in" }));
    expect(mocks.endOnStream).toHaveBeenCalledOnce();
    expect(mocks.setPrivateSignIn).not.toHaveBeenCalled();
  });

  it("starts private sign-in from the menu and says so until the person ends it", async () => {
    setup();
    mocks.streamedServerTab = true;
    mocks.setPrivateSignIn.mockResolvedValue({ _tag: "Success", value: undefined });
    await using screen = await render(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    const end = page.getByRole("button", { name: "End private sign-in" });
    await expect.element(end).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Preview menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Sign in privately" }));
    const call = (active: boolean) => ({
      environmentId: TEST_THREAD_REF.environmentId,
      input: { threadId: TEST_THREAD_REF.threadId, tabId: "tab-1", private: active },
    });
    expect(mocks.setPrivateSignIn).toHaveBeenLastCalledWith(call(true));
    // Only the server's word turns the bar on or off.
    await expect.element(end).not.toBeInTheDocument();

    mocks.privateSignIn = true;
    await screen.rerender(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    await expect
      .element(page.getByText("Private sign-in. Agents can't see this tab."))
      .toBeVisible();
    mocks.setPrivateSignIn.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("The connection dropped.")),
    });
    await userEvent.click(end);
    expect(mocks.setPrivateSignIn).toHaveBeenLastCalledWith(call(false));
    await expect.element(page.getByText("Private sign-in is still on")).toBeVisible();
    await expect.element(end).toBeEnabled();
  });

  it("lets a second tab end private sign-in while the first is still ending", async () => {
    setup();
    mocks.streamedServerTab = mocks.privateSignIn = true;
    const first = Promise.withResolvers<{ _tag: "Success"; value: undefined }>();
    mocks.setPrivateSignIn
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ _tag: "Success", value: undefined });
    await using screen = await render(view());
    const end = page.getByRole("button", { name: "End private sign-in" });
    await userEvent.click(end);
    await expect.element(end).toBeDisabled();

    mocks.tabId = "tab-2";
    await screen.rerender(view());
    await expect.element(end).toBeEnabled();
    await userEvent.click(end);
    expect(mocks.setPrivateSignIn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ tabId: "tab-2", private: false }),
      }),
    );
    mocks.tabId = "tab-1";
    await screen.rerender(view());
    await expect.element(end).toBeDisabled();
    first.resolve({ _tag: "Success", value: undefined });
    await expect.element(end).toBeEnabled();
  });

  it("keeps stray typing and pastes out of the composer while a private sign-in shows", async () => {
    setup();
    mocks.streamedServerTab = true;
    const taken: string[] = [];
    using cleanup = new DisposableStack();
    const stop = cleanup.adopt(new AbortController(), (controller) => controller.abort());
    const options = { capture: true, signal: stop.signal };
    window.addEventListener(
      "keydown",
      (event) => shouldTypeToFocusComposer(event) && taken.push(`key ${event.key}`),
      options,
    );
    window.addEventListener(
      "paste",
      (event) => shouldPasteToFocusComposer(event) && taken.push("paste"),
      options,
    );
    /** Presses a key and pastes with nothing focused, and returns what the composer would take. */
    const takenByComposer = async () => {
      taken.length = 0;
      expect(document.activeElement).toBe(document.body);
      await userEvent.keyboard("p");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "made-up-password");
      document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
      return [...taken];
    };
    const thread = (hidden = false) => (
      <div style={hidden ? { display: "none" } : undefined}>{view()}</div>
    );
    const end = page.getByRole("button", { name: "End private sign-in" });

    await using screen = await render(thread());
    expect(await takenByComposer()).toEqual(["key p", "paste"]);

    mocks.privateSignIn = true;
    await screen.rerender(thread());
    await expect.element(end).toBeVisible();
    expect(await takenByComposer()).toEqual([]);

    // A thread kept in the background must not stop typing in the one on screen.
    await screen.rerender(thread(true));
    await expect.element(end).not.toBeInTheDocument();
    expect(document.querySelector("[data-private-sign-in]")).not.toBeNull();
    expect(await takenByComposer()).toEqual(["key p", "paste"]);
  });
});
