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
  fixedViewport: false,
  crashed: false,
  reload: vi.fn(async () => true),
  endOnStream: vi.fn(() => false),
  streamNavigate: vi.fn(async (_url: string) => true),
  surface: vi.fn<(props: { onControl: (control: PreviewStreamControl) => void }) => void>(),
  legacyServer: false,
  privateSignIn: false,
  tabId: "tab-1",
  setPrivateSignIn: vi.fn(),
  closePreview: vi.fn(async () => ({ _tag: "Success", value: undefined })),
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
              ...(mocks.privateSignIn ? { privateSignIn: true, headless: true } : {}),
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
              headless: mocks.streamedServerTab,
              runtime: mocks.nativeServerTab || mocks.streamedServerTab ? "server" : "desktop",
              viewport: mocks.fixedViewport
                ? { _tag: "freeform", width: 800, height: 600 }
                : FILL_PREVIEW_VIEWPORT,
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
  const legacy = Atom.make({
    environment: { platform: {}, capabilities: { previewPrivateSignIn: true } },
  });
  const config = Atom.make({
    environment: {
      platform: {},
      capabilities: { previewPrivateSignIn: true, previewExclusivePrivateSignIn: true },
    },
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => (mocks.legacyServer ? legacy : config)) as never,
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: never, options: never) => {
      const run = actual.useAtomCommand(command, options);
      if (options === "preview close") return mocks.closePreview;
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
      () => ({
        reload: mocks.reload,
        endPrivateSignIn: mocks.endOnStream,
        navigate: mocks.streamNavigate,
      }),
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
import { BrowserSessionBar } from "~/jones/browserSession/BrowserSessionBar";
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
  mocks.fixedViewport = false;
  mocks.crashed = false;
  mocks.legacyServer = false;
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

  it.each([false, true])("offers fit only for resizable agent tabs (fixed: %s)", async (fixed) => {
    setup();
    mocks.streamedServerTab = true;
    mocks.fixedViewport = fixed;
    await using screen = await render(view());
    for (const controller of ["agent", "you"] as const) {
      await act(() =>
        mocks.surface.mock.calls.at(-1)![0].onControl({
          controller,
          canOperate: true,
          generation: 1,
          dialog: null,
        }),
      );
    }
    await userEvent.click(screen.getByRole("button", { name: /· Chromium ·/ }));
    await expect.element(page.getByRole("menuitem", { name: "Browser settings…" })).toBeVisible();
    const fit = page.getByRole("menuitemcheckbox", { name: "Fit page to panel" });
    if (fixed) await expect.element(fit).not.toBeInTheDocument();
    else await expect.element(fit).toBeVisible();
    await userEvent.keyboard("{Escape}");
  });

  it("omits the separator for a crash with a hidden host", async () => {
    const { PreviewUnreachable } = await import("./PreviewUnreachable");
    await using screen = await render(
      <PreviewUnreachable url="" code={-2} description="Page crashed" onReload={vi.fn()} />,
    );
    await expect.element(screen.getByText("Page crashed.", { exact: true })).toBeVisible();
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

  it("lets a blocked operator close the private tab without revealing it or ending sign-in", async () => {
    setup();
    mocks.idleServerTab = mocks.streamedServerTab = mocks.privateSignIn = true;
    await using screen = await render(view());
    await act(() =>
      mocks.surface.mock.calls.at(-1)![0].onControl({
        controller: "another-viewer",
        canOperate: false,
        generation: 1,
        dialog: null,
      }),
    );
    expect(screen.getByRole("button", { name: "Open in system browser" }).query()).toBeNull();
    await expect
      .element(screen.getByText("Private sign-in is active in another viewer."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "End private sign-in" }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Preview menu" }));
    await expect
      .element(page.getByRole("menuitem", { name: "End private sign-in" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(mocks.closePreview).toHaveBeenCalledWith({
      environmentId: TEST_THREAD_REF.environmentId,
      input: { threadId: TEST_THREAD_REF.threadId, tabId: "tab-1" },
    });
    expect(mocks.setPrivateSignIn).not.toHaveBeenCalled();
    expect(mocks.endOnStream).not.toHaveBeenCalled();
  });

  it("records public address submissions before and after private sign-in only", async () => {
    setup();
    mocks.streamedServerTab = true;
    await using screen = await render(view());
    await act(() =>
      mocks.surface.mock.calls
        .at(-1)![0]
        .onControl({ controller: "you", canOperate: true, generation: 1, dialog: null }),
    );
    for (const part of ["before", "during", "after"]) {
      mocks.privateSignIn = part === "during";
      await screen.rerender(view());
      const address = screen.getByLabelText("Search or enter URL");
      await userEvent.click(address);
      await userEvent.fill(address, "https://example.test/" + part);
      await userEvent.keyboard("{Enter}");
    }
    expect(mocks.streamNavigate).toHaveBeenCalledTimes(3);
    for (const recorded of [mocks.recordVisitForThread, mocks.rememberPreviewUrl]) {
      expect(recorded.mock.calls.map((call) => call[1])).toEqual([
        "https://example.test/before",
        "https://example.test/after",
      ]);
    }
  });

  it("warns throughout a legacy handoff and still lets the operator end it", async () => {
    setup();
    mocks.legacyServer = mocks.streamedServerTab = mocks.privateSignIn = true;
    mocks.setPrivateSignIn.mockResolvedValue({ _tag: "Success", value: undefined });
    await using screen = await render(view());
    await expect.element(screen.getByText(/other viewers may see this page/i)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "End private sign-in" }));
    expect(mocks.setPrivateSignIn).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ private: false }) }),
    );
    const { PrivateSignInBar } = await import("~/jones/previewPrivacy/PrivateSignInBar");
    await using mini = await render(
      <PrivateSignInBar
        threadRef={TEST_THREAD_REF}
        snapshot={{
          threadId: TEST_THREAD_REF.threadId,
          tabId: "tab-1",
          runtime: "server",
          privateSignIn: true,
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-07-13T00:00:00.000Z",
        }}
      />,
    );
    await expect.element(mini.getByText(/other viewers may see this page/i)).toBeVisible();
    await expect.element(mini.getByRole("button", { name: "End private sign-in" })).toBeEnabled();
  });

  it("shows the floating browser owner a warning before acknowledging it on the next End", async () => {
    setup();
    mocks.setPrivateSignIn
      .mockResolvedValueOnce({ _tag: "Success", value: { outcome: "changed", warningId: "first" } })
      .mockResolvedValueOnce({ _tag: "Success", value: { outcome: "cleared" } });
    const { PrivateSignInBar } = await import("~/jones/previewPrivacy/PrivateSignInBar");
    await using mini = await render(
      <ToastProvider timeout={0}>
        <PrivateSignInBar
          threadRef={TEST_THREAD_REF}
          snapshot={{
            threadId: TEST_THREAD_REF.threadId,
            tabId: "tab-1",
            runtime: "server",
            headless: true,
            privateSignIn: true,
            navStatus: { _tag: "Idle" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-07-13T00:00:00.000Z",
          }}
        />
      </ToastProvider>,
    );
    const end = mini.getByRole("button", { name: "End private sign-in" });
    await userEvent.click(end);
    await expect
      .element(page.getByText(/The page changed. Check it before ending again/))
      .toBeVisible();
    expect(mocks.setPrivateSignIn.mock.calls[0]![0].input.releaseWarningId).toBeNull();
    await userEvent.click(end);
    expect(mocks.setPrivateSignIn.mock.calls[1]![0].input.releaseWarningId).toBe("first");
    await expect.element(page.getByText(/it was cleared before sharing/)).toBeVisible();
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

  it.each([
    [false, /Private sign-in requires a streamed tab/],
    [true, /Update the server for exclusive private sign-in/],
  ] as const)(
    "explains why private sign-in is disabled (legacy server %s)",
    async (legacy, reason) => {
      setup();
      mocks.legacyServer = mocks.streamedServerTab = legacy;
      mocks.nativeServerTab = !legacy;
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "Preview menu" }));
      await expect.element(page.getByRole("menuitem", { name: reason })).toBeDisabled();
      expect(mocks.setPrivateSignIn).not.toHaveBeenCalled();
    },
  );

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
      input: {
        threadId: TEST_THREAD_REF.threadId,
        tabId: "tab-1",
        private: active,
        ...(!active ? { releaseWarningId: null } : {}),
      },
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

describe("BrowserSessionBar", () => {
  const control = { controller: "agent", canOperate: true, generation: 1, dialog: null } as const;
  const defaults = {
    host: "Mac mini",
    machine: "mac-mini",
    profile: "Work",
    engine: "Google Chrome 159",
    profiles: [{ id: "home", name: "Home" }],
    onOpenProfile: () => {},
    privateSignIn: false,
    stream: "fresh",
    control,
    tunnelHost: null,
    onAction: () => {},
  } as const;

  it.each([360, 540, 900])("keeps the host, profile and action visible at %i", async (width) => {
    const [previousWidth, previousHeight] = [window.innerWidth, window.innerHeight] as const;
    await page.viewport(width, 620);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(previousWidth, previousHeight),
    };
    const container = document.createElement("div");
    container.style.width = width + "px";
    const action = vi.fn();
    await using screen = await render(<BrowserSessionBar {...defaults} onAction={action} />, {
      container,
    });
    await document.fonts.ready;
    const bar = container.querySelector("[data-browser-session]")!;
    const identity = screen.getByRole("button", { name: "Mac mini · Google Chrome 159 · Work" });
    const take = screen.getByRole("button", { name: "Take control" });
    await expect.element(identity).toBeVisible();
    await expect.element(screen.getByText("Work", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Mac mini", { exact: true })).toBeVisible();
    const frame = bar.getBoundingClientRect();
    const left = identity.element().getBoundingClientRect();
    const right = take.element().getBoundingClientRect();
    expect(bar.scrollWidth).toBeLessThanOrEqual(width);
    expect(left.left).toBeGreaterThan(frame.left);
    expect(left.right).toBeLessThan(right.left);
    expect(right.right).toBeLessThan(frame.right);
    expect(Math.abs(left.top + left.height / 2 - right.top - right.height / 2)).toBeLessThan(1);
    if (width >= 540) expect(frame.height).toBeLessThanOrEqual(32);
    await userEvent.click(take);
    expect(action).toHaveBeenCalledWith("takeControl");
    await screen.rerender(
      <BrowserSessionBar
        {...defaults}
        profile={"International".repeat(4)}
        host={"Headquarters".repeat(4)}
        privateSignIn
      />,
    );
    expect(bar.scrollWidth).toBeLessThanOrEqual(width);
    const end = screen.getByRole("button", { name: "End private sign-in" });
    await expect.element(end).toBeVisible();
    const label = end.element().querySelector("span")!;
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  });

  it("explains sign-in scope and opens the same page in a chosen profile", async () => {
    const open = vi.fn();
    const fit = vi.fn();
    await using screen = await render(
      <BrowserSessionBar
        {...defaults}
        control={{ ...control, controller: "you" }}
        fit={{ checked: false, change: fit }}
        onOpenProfile={open}
      />,
    );
    const identity = screen.getByRole("button", { name: /Mac mini/ });
    await userEvent.click(identity);
    await expect
      .element(
        page.getByText("Sign-ins stay on Mac mini in this profile, separate from your own Chrome."),
      )
      .toBeVisible();
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Fit page to panel" }));
    expect(fit.mock.calls[0]?.[0]).toBe(true);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(identity);
    await userEvent.hover(
      page.getByRole("menuitem", { name: "Open this page in another profile" }),
    );
    await expect.element(page.getByText("New tab on Mac mini")).toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: "Home" }));
    expect(open).toHaveBeenCalledWith("home");
  });

  it("keeps duplicate numbers outside truncated managed profile names", async () => {
    const { profileLabels } = await import("~/jones/browserEngine/serverProfiles");
    const name = "A managed profile with an exceptionally long name";
    const profiles = profileLabels(
      ["one", "two"].map((id) => ({ id, name, storeClass: "managed-chrome" as const })),
    );
    const { browserIdentity } = await import("~/jones/browserSession/sessionState");
    const identity = browserIdentity(
      {
        profileId: "two",
        runtime: "server",
        threadId: "thread",
        tabId: "tab",
        navStatus: { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
      profiles,
    );
    await using screen = await render(
      <div style={{ width: 390 }}>
        <BrowserSessionBar {...defaults} {...identity} profiles={profiles} />
      </div>,
    );
    const active = screen.getByText("(2)", { exact: true }).element();
    expect(active.closest(".truncate")).toBeNull();
    expect(active.getBoundingClientRect().right).toBeLessThanOrEqual(
      active.closest("button")!.getBoundingClientRect().right,
    );
    await userEvent.click(screen.getByRole("button", { name: /Mac mini/ }));
    await userEvent.hover(
      page.getByRole("menuitem", { name: "Open this page in another profile" }),
    );
    await expect.element(page.getByText("New tab on Mac mini")).toBeVisible();
    for (const suffix of ["(1)", "(2)"]) {
      const number = page.getByRole("menuitem").getByText(suffix, { exact: true }).query();
      expect(number).not.toBeNull();
      expect(number!.closest(".truncate")).toBeNull();
      const row = number!.parentElement!;
      expect(row.nextElementSibling!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        row.getBoundingClientRect().bottom - 1,
      );
      expect(number!.getBoundingClientRect().right).toBeLessThanOrEqual(
        number!.parentElement!.getBoundingClientRect().right,
      );
    }
  });

  it("labels managed profiles and prevents opening a profile in setup", async () => {
    const open = vi.fn();
    const refresh = vi.fn();
    await using screen = await render(
      <BrowserSessionBar
        {...defaults}
        profiles={[
          {
            id: "managed-1",
            name: "Work",
            storeClass: "managed-chrome",
            provisioningState: "ready",
          },
          {
            id: "managed-2",
            name: "Home",
            storeClass: "managed-chrome",
            provisioningState: "setup-open",
          },
        ]}
        onOpenProfile={open}
        onRefreshProfiles={refresh}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Mac mini/ }));
    expect(refresh).toHaveBeenCalledOnce();
    await userEvent.hover(
      page.getByRole("menuitem", { name: "Open this page in another profile" }),
    );
    await expect
      .element(page.getByRole("menuitem", { name: /Home.*Setup open/ }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.click(page.getByRole("menuitem", { name: /Work.*Managed Chrome/ }));
    expect(open).toHaveBeenCalledWith("managed-1");
  });

  it("prevents a copy of a private page and keeps the typing guard mounted during reconnect", async () => {
    const open = vi.fn();
    const action = vi.fn();
    await using screen = await render(
      <BrowserSessionBar
        {...defaults}
        privateSignIn
        stream="stale"
        move={{ label: "Open on this computer", open }}
        onAction={action}
      />,
    );
    expect(screen.container.querySelector("[data-private-sign-in]")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(action).toHaveBeenCalledWith("reconnect");
    await userEvent.click(screen.getByRole("button", { name: /Mac mini/ }));
    await expect
      .element(page.getByRole("menuitem", { name: "Open on this computer" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByRole("menuitem", { name: "Open this page in another profile" }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("keeps unclaimed sign-in actionable when frames are withheld and hides close for readers", async () => {
    const action = vi.fn();
    const privateTab = { ...defaults, privateSignIn: true, onAction: action };
    const unclaimed = { ...control, controller: "unclaimed" as const };
    await using screen = await render(
      <BrowserSessionBar {...privateTab} stream="stalled" control={unclaimed} />,
    );
    await expect.element(screen.getByText("Private sign-in")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(action).toHaveBeenCalledWith("takeControl");
    await screen.rerender(
      <BrowserSessionBar
        {...privateTab}
        stream="stale"
        control={{ ...unclaimed, canOperate: false }}
      />,
    );
    await expect
      .element(screen.getByText("Private sign-in is active in another viewer."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Close tab|End private sign-in|Reconnect/ }))
      .not.toBeInTheDocument();
  });

  it("explains a disabled takeover when another viewer holds the page", async () => {
    const action = vi.fn();
    await using screen = await render(
      <BrowserSessionBar
        {...defaults}
        control={{ ...control, controller: "another-viewer" }}
        onAction={action}
      />,
    );
    const take = screen.getByRole("button", { name: "Take control" });
    await expect.element(take).toHaveAttribute("aria-disabled", "true");
    (take.element() as HTMLButtonElement).click();
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    ["agent", false, "Take control", "takeControl"],
    ["you", false, "Release control", "releaseControl"],
    ["you", true, "End private sign-in", "endPrivateSignIn"],
  ] as const)(
    "keeps %s control available during a stale picture (private: %s)",
    async (controller, privateSignIn, label, expected) => {
      const action = vi.fn();
      const container = document.createElement("div");
      container.style.width = "320px";
      await using screen = await render(
        <BrowserSessionBar
          {...defaults}
          control={{ ...control, controller }}
          privateSignIn={privateSignIn}
          stream="stale"
          onAction={action}
        />,
        { container },
      );
      const button = screen.getByRole("button", { name: label });
      const reconnect = screen.getByRole("button", { name: "Reconnect" });
      await expect.element(button).toBeVisible();
      await expect.element(reconnect).toBeVisible();
      expect(container.scrollWidth).toBeLessThanOrEqual(320);
      await userEvent.click(button);
      await userEvent.click(reconnect);
      expect(action.mock.calls).toEqual([[expected], ["reconnect"]]);
    },
  );
});
