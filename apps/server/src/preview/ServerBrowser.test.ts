import * as Clock from "effect/Clock";
import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Playwright download mocks perform real file operations outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import {
  type CompanionDown,
  type CompanionUp,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationLoadError,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type PreviewSavedDownload,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { PreviewStandardToolkit } from "../mcp/toolkits/preview/tools.ts";
import { layerStandard } from "../mcp/toolkits/preview/handlers.ts";
import * as PreviewControlsHandlers from "../mcp/toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { SessionControl } from "./SessionControl.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as Placement from "../jones/previewCompanion/RenderPlacement.ts";
import * as Selection from "../jones/previewCompanion/RenderHostSelection.ts";
import * as CompanionRegistration from "../jones/previewCompanion/registration.ts";
import * as CompanionRegistry from "../jones/previewCompanion/CompanionHostRegistry.ts";
import { promoteRetainedDownload } from "../jones/previewPrivacy/downloadPromotion.ts";
import * as Logger from "effect/Logger";

vi.mock("node:fs/promises", { spy: true });

vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      if (realContextOverride) return realContextOverride;
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      const setupFailure = pageSetupFailure;
      if (setupFailure) {
        context.newCDPSession = async () => {
          throw setupFailure;
        };
      }
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async scratchPage() {
      const gate = scratchGate;
      scratchEntered?.resolve();
      await gate?.promise;
      if (encoderPageOverride) return encoderPageOverride;
      const encoder = makeEncoderPage();
      encoders.push(encoder);
      return encoder as unknown as Page;
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext(undefined, desktopPageUrl);
      context.page.viewportSize.mockReturnValue(null);
      const browser = { close: vi.fn(async () => {}) };
      desktopConnections.push({ endpoint, context, browser });
      desktopConnectionStarted?.resolve();
      await desktopConnectionGate?.promise;
      return { browser, page: context.page as unknown as Page };
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

function makeFrame() {
  const frame = {
    copy: "",
    detached: false,
    isDetached: () => frame.detached,
    recording: Promise.withResolvers<void>(),
  };
  return frame;
}

const PNG_HEADER = (() => {
  const header = Buffer.alloc(24);
  header.write("IHDR", 12);
  header.writeUInt32BE(1280, 16);
  header.writeUInt32BE(800, 20);
  return header.toString("base64");
})();

const makeJpeg = (width: number, height: number) => {
  const bytes = Buffer.alloc(17);
  bytes.writeUInt16BE(0xffd8, 0);
  bytes.writeUInt16BE(0xffc0, 2);
  bytes.writeUInt16BE(11, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  bytes[11] = 1;
  bytes.writeUInt16BE(0xffd9, 15);
  return bytes.toString("base64");
};

function makeSession(
  frame: ReturnType<typeof makeFrame> | undefined,
  viewport: { width: number; height: number },
) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, listener: (...args: unknown[]) => void) => events.on(name, listener)),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Fetch.enable" && initialAuthChallenge) {
        events.emit("Fetch.authRequired", initialAuthChallenge);
      }
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        if ((input as { format: string }).format === "jpeg" && heldStill) await heldStill();
        // A snapshot sizes its screenshot from the PNG header; viewers get JPEG frames as-is.
        return { data: (input as { format: string }).format === "png" ? PNG_HEADER : "ZnJhbWU=" };
      }
      // Snapshots shrink their screenshot in the page; the header stands in for the result.
      if (method === "Runtime.callFunctionOn") return { result: { value: PNG_HEADER } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const worldContexts: Record<string, number> = {
          "t3-preview-viewport": 9,
          "t3-preview-title": 11,
          "t3-preview": 1,
        };
        return {
          executionContextId: worldContexts[(input as { worldName: string }).worldName] ?? 7,
        };
      }
      // A title watch answers at once and reports a change through its binding.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return { result: { type: "undefined" } };
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1) {
        return { result: { value: [] } };
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") frame?.recording.resolve();
      // The recorder drops its last copy on every copy or cut key it sees.
      if (
        method === "Input.dispatchKeyEvent" &&
        ["copy", "cut"].includes((input as { commands?: Array<string> }).commands?.[0] ?? "")
      ) {
        if (focusedFrame) focusedFrame.copy = keyCopy;
        else pageCopy = keyCopy;
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const value = frame ? frame.copy : pageCopy;
        if (frame) frame.copy = "";
        else pageCopy = "";
        return { result: { value } };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 9)
        return desktopSizeAnswer?.() ?? { result: { value: { ...viewport } } };
      return { result: { value: "evaluated" } };
    }),
  };
}

function fileChooserElement(accept: string) {
  return {
    getAttribute: async () => accept,
    evaluate: (probe: (element: { ownerDocument: unknown }) => boolean) =>
      Promise.resolve(
        probe({
          ownerDocument: (globalThis as typeof globalThis & { document?: unknown }).document,
        }),
      ),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const nativeFileChooser = vi.fn();
  const setChooserFiles = vi.fn(async (_files: unknown) => {});
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = initialUrl;
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  const cssViewport = { width: 1920, height: 1080 };
  let closed = false;
  let contextClosed = false;
  let connected = true;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    nativeFileChooser,
    setChooserFiles,
    openFileChooser: () => {
      if (
        !events.emit("filechooser", {
          isMultiple: () => false,
          element: () => fileChooserElement(".csv"),
          setFiles: setChooserFiles,
        })
      ) {
        nativeFileChooser();
      }
    },
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string, _options?: { timeout?: number; waitUntil?: string }) => {
      const pending = initialNavigation;
      initialNavigation = null;
      await pending?.();
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_state?: string, _options?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    // Models Playwright: unload handlers always run, but `beforeunload` only with
    // `runBeforeUnload`, and a guarding page stays open behind a `beforeunload` dialog.
    beforeUnload: "none" as "none" | "listen" | "guard",
    unloadEvents: [] as string[],
    beforeUnloadDialog: null as null | {
      accept: ReturnType<typeof vi.fn>;
      dismiss: ReturnType<typeof vi.fn>;
    },
    // Set to hold the page open after `beforeunload` until resolved, as Playwright's
    // `runBeforeUnload` close resolves before the page actually closes.
    unloadGate: null as PromiseWithResolvers<void> | null,
    removed: false,
    pagehideBinding: null as (() => void) | null,
    pagehideWatched: Promise.withResolvers<void>(),
    exposeFunction: vi.fn(async (_name: string, callback: () => void) => {
      page.pagehideBinding = callback;
      page.pagehideWatched.resolve();
    }),
    close: vi.fn(async (options?: { runBeforeUnload?: boolean }) => {
      if (closed) return;
      const finish = () => {
        if (closed || page.removed) return;
        page.unloadEvents.push("pagehide");
        page.pagehideBinding?.();
        page.unloadEvents.push("visibilitychange");
        closed = true;
        events.emit("close");
      };
      if (!options?.runBeforeUnload || page.beforeUnload === "none") return finish();
      page.unloadEvents.push("beforeunload");
      if (page.beforeUnload === "listen" && page.unloadGate) {
        void page.unloadGate.promise.then(finish);
        return;
      }
      if (page.beforeUnload === "listen") return finish();
      const dialog = {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: vi.fn(async () => finish()),
        dismiss: vi.fn(async () => {}),
      };
      page.beforeUnloadDialog = dialog;
      events.emit("dialog", dialog);
    }),
  };
  const context = {
    page,
    browser: () => ({ isConnected: () => connected }),
    disconnect: () => {
      connected = false;
      for (const session of sessions) session.emit("close");
    },
    sessions,
    cssViewport,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async (target: unknown) => {
      const session = makeSession(
        target === page || (typeof target === "object" && target !== null && "context" in target)
          ? undefined
          : (target as ReturnType<typeof makeFrame>),
        cssViewport,
      );
      sessions.push(session);
      await sessionHook?.(session, sessions.length);
      return session;
    },
    closing: Promise.withResolvers<void>(),
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      context.closing.resolve();
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

// Runs the real encoder script against fake canvas and MediaRecorder globals.
function makeEncoderPage() {
  let paintedFrame = "";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage(bitmap: { pixels: string }) {
        paintedFrame = bitmap.pixels;
      },
      fillRect() {},
    }),
    captureStream: (frameRate?: number) => ({
      frameRate,
      getTracks: () => [],
      getVideoTracks: () => [{ requestFrame() {} }],
    }),
  };
  const video = {
    play: async () => {},
    pause() {},
    requestVideoFrameCallback: (callback: () => void) => queueMicrotask(callback),
  };
  class FakeMediaRecorder {
    static isTypeSupported = (type: string) => type === "video/webm";
    mimeType = "video/webm";
    state = "inactive";
    onstart: (() => void) | null = null;
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    readonly stream: { frameRate?: number };
    constructor(stream: { frameRate?: number }, options: { videoBitsPerSecond: number }) {
      this.stream = stream;
      encoderStreams.push({
        frameRate: stream.frameRate,
        bitsPerSecond: options.videoBitsPerSecond,
      });
    }
    start() {
      this.state = "recording";
      this.onstart?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([paintedFrame]) });
      this.onstop?.();
    }
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => (tag === "video" ? video : canvas) },
    Path2D: function Path2D() {},
    MediaRecorder: FakeMediaRecorder,
    createImageBitmap: async (blob: Blob) => {
      await decodeGate?.promise;
      return { width: 1280, height: 800, pixels: await blob.text(), close() {} };
    },
    atob,
    btoa,
    Blob,
    performance,
    setInterval,
    clearInterval,
  };
  sandbox.window = sandbox;
  const context = NodeVM.createContext(sandbox);
  return {
    ...makeContext().page,
    evaluate: vi.fn(async (script: string | ((arg: unknown) => unknown), arg?: unknown) => {
      await encoderGate?.(script);
      return typeof script === "string"
        ? NodeVM.runInContext(script, context)
        : NodeVM.runInContext(`(${script.toString()})`, context)(arg);
    }),
  };
}

let scratchGate: PromiseWithResolvers<void> | null = null;
let scratchEntered: PromiseWithResolvers<void> | null = null;
let encoderGate: ((script: string | ((arg: unknown) => unknown)) => Promise<void>) | null = null;
let desktopSizeAnswer: (() => Record<string, unknown> | Promise<Record<string, unknown>>) | null =
  null;
let sessionHook:
  | ((session: ReturnType<typeof makeSession>, index: number) => Promise<void>)
  | null = null;
const encoders: ReturnType<typeof makeEncoderPage>[] = [];
const contexts: ReturnType<typeof makeContext>[] = [];
let encoderPageOverride: Page | undefined;
let realContextOverride: BrowserContext | undefined;
const encoderStreams: Array<{ frameRate: number | undefined; bitsPerSecond: number }> = [];
let decodeGate: PromiseWithResolvers<void> | null = null;
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
let heldStill: (() => Promise<void>) | null = null;
let pageCopy = "";
let keyCopy = "";
let focusedFrame: ReturnType<typeof makeFrame> | null = null;
let contextFailure: Error | null = null;
let pageSetupFailure: Error | null = null;
let initialNavigation: (() => Promise<void>) | null = null;
let initialAuthChallenge: typeof basicChallenge | null = null;
let desktopRendersNext = false;
let desktopPageUrl = "about:blank";
let desktopConnectionGate: PromiseWithResolvers<void> | null = null;
let desktopConnectionStarted: PromiseWithResolvers<void> | null = null;
const desktopDetaches = new NodeEvents.EventEmitter();
let desktopReleased = Promise.withResolvers<void>();
const desktopTabs = new Set<string>();
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    desktopRendersNext = false;
    desktopTabs.add(tabId);
  }
  return desktopTabs.has(tabId);
};
/** When set, a desktop that has not attached a tab waits for it the way the real channel does. */
let desktopAttachesLate = false;
let desktopAttachWaiting = Promise.withResolvers<void>();
const shownDesktopTabs = new (class extends Set<string> {
  override add(tabId: string) {
    super.add(tabId);
    desktopDetaches.emit("shown", tabId);
    return this;
  }
})();
const releasedDesktopTabs: Array<string> = [];
const desktopViewerSizes: Array<string | null> = [];
const desktopViewerSizeOffers = new NodeEvents.EventEmitter();
const desktopLoadFailures = new Map<string, PreviewAutomationLoadError>();
let desktopDetachSubscribed = Promise.withResolvers<void>();
const desktopTurns = new NodeEvents.EventEmitter();
const desktopConnections: Array<{
  endpoint: string;
  context: ReturnType<typeof makeContext>;
  browser: { close: ReturnType<typeof vi.fn> };
}> = [];
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const desktopRuntimeIdentity = {
  schemaVersion: 1,
  runtimeKind: "electron",
  runtimeInstanceId: "desktop-fixture",
  appVersion: "0.1.0",
  buildCommit: null,
} as const;
const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    available: true,
    awaitAttached: (key, timeout) =>
      !desktopAttachesLate || desktopRenders(key.tabId)
        ? Effect.sync(() => desktopRenders(key.tabId))
        : Effect.raceFirst(
            Stream.callback<string>((queue) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const onAttach = (attached: { tabId: string }) =>
                    Queue.offerUnsafe(queue, attached.tabId);
                  desktopDetaches.on("attach", onAttach);
                  return onAttach;
                }),
                (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
              ),
            ).pipe(
              Stream.filter((tabId) => tabId === key.tabId),
              Stream.runHead,
              Effect.as(true),
            ),
            Effect.sync(() => desktopAttachWaiting.resolve()).pipe(
              Effect.andThen(Effect.sleep(timeout)),
              Effect.as(false),
            ),
          ),
    detached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onDetach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("detach", onDetach);
          desktopDetachSubscribed.resolve();
          return onDetach;
        }),
        (onDetach) => Effect.sync(() => desktopDetaches.off("detach", onDetach)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onAttach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("attach", onAttach);
          return onAttach;
        }),
        (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
      ),
    ),
    isAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    runtimeEvidence: (key) =>
      Effect.sync(() =>
        desktopRenders(key.tabId)
          ? { runtimeIdentity: desktopRuntimeIdentity, attachmentGeneration: 1 }
          : null,
      ),
    isShown: (key) => shownDesktopTabs.has(key.tabId),
    awaitShown: (key, timeout) =>
      shownDesktopTabs.has(key.tabId)
        ? Effect.succeed(true)
        : Effect.callback<boolean>((resume) => {
            const onShown = (tabId: string) => {
              if (tabId === key.tabId) resume(Effect.succeed(true));
            };
            desktopDetaches.on("shown", onShown);
            return Effect.sync(() => desktopDetaches.off("shown", onShown));
          }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) })),
    loadFailure: (key) => desktopLoadFailures.get(key.tabId),
    endpoint: (key) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${key.tabId}`), () =>
        Effect.sync(() => {
          releasedDesktopTabs.push(key.tabId);
          desktopDetaches.emit("release", key.tabId);
          desktopReleased.resolve();
        }),
      ),
    pointer: () => Effect.void,
    viewerSize: (_key, size) =>
      Effect.sync(() => {
        desktopViewerSizes.push(size && `${size.width}x${size.height}`);
        desktopViewerSizeOffers.emit("offer");
      }),
    turn: (threadId, active) => Effect.sync(() => desktopTurns.emit("turn", threadId, active)),
  }),
  PreviewAgentActivity.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const placementLayer = ServerBrowser.layer.pipe(
  Layer.provideMerge(CompanionRegistration.servicesLayer.pipe(Layer.provideMerge(dependencies))),
);
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});
/** Fills a viewer's output with frames; resolves once every one of them is acknowledged. */
const stallViewer = (
  viewer: ServerBrowser.ServerBrowserViewer,
  item?: ServerBrowser.ServerBrowserViewerOutput,
) => {
  const output = viewer.output;
  if (!Queue.isQueue<ServerBrowser.ServerBrowserViewerOutput, never>(output))
    throw new Error("Expected the server-owned viewer output queue");
  if (item !== undefined) {
    while (Queue.offerUnsafe(output, item)) {
      /* Fill the bounded queue with the exact offered item. */
    }
    return Effect.void;
  }
  const acked = Promise.withResolvers<void>();
  let unacked = 0;
  const ack = Effect.sync(() => {
    if (--unacked === 0) acked.resolve();
  });
  while (Queue.offerUnsafe(output, { _tag: "frame", data: Buffer.alloc(0), ack })) unacked++;
  return Effect.promise(() => acked.promise);
};
const viewportSizes = (items: ReadonlyArray<ServerBrowser.ServerBrowserViewerOutput>) =>
  items.flatMap((item) => (item._tag === "viewport" ? [`${item.width}x${item.height}`] : []));
const openDesktopViewer = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const manager = yield* Manager.PreviewManager;
  desktopRendersNext = true;
  const { tabId } = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
  const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
  const context = desktopConnections[0]!.context;
  const cdp = context.sessions[0]!;
  const resize = (width: number, height: number) => {
    Object.assign(context.cssViewport, { width, height });
    return Effect.promise(() => cdp.emitAsync("Page.frameResized"));
  };
  return { tabId, viewer, context, cdp, resize };
});

beforeEach(() => {
  scratchGate = null;
  scratchEntered = null;
  encoderGate = null;
  sessionHook = null;
  desktopSizeAnswer = null;
  encoders.length = 0;
  contexts.length = 0;
  encoderPageOverride = undefined;
  realContextOverride = undefined;
  encoderStreams.length = 0;
  decodeGate = null;
  contextRequests.length = 0;
  contextGate = null;
  heldStill = null;
  contextFailure = null;
  pageSetupFailure = null;
  initialNavigation = null;
  initialAuthChallenge = null;
  pageCopy = "";
  keyCopy = "";
  focusedFrame = null;
  desktopTabs.clear();
  shownDesktopTabs.clear();
  desktopLoadFailures.clear();
  desktopRendersNext = false;
  desktopAttachesLate = false;
  desktopAttachWaiting = Promise.withResolvers<void>();
  desktopPageUrl = "about:blank";
  desktopConnectionGate = null;
  desktopConnectionStarted = null;
  releasedDesktopTabs.length = 0;
  desktopViewerSizes.length = 0;
  desktopReleased = Promise.withResolvers<void>();
  desktopDetachSubscribed = Promise.withResolvers<void>();
  desktopConnections.length = 0;
});

it.live("a selected companion attachment failure never becomes a headless fallback", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const broker = yield* Broker.PreviewAutomationBroker;
    const manager = yield* Manager.PreviewManager;
    yield* Effect.yieldNow;
    const error = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      })
      .pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "PreviewAutomationExecutionError",
      outcome: "not_started",
    });
    expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toEqual([]);
    expect(contextRequests).toEqual([]);
    expect(desktopConnections).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(
          Layer.mock(Placement.RenderPlacement, {
            channel: {
              availableFor: () => Effect.die("unexpected companion channel operation"),
              mount: () => Effect.die("unexpected companion channel operation"),
              unmount: () => Effect.die("unexpected companion channel operation"),
              awaitAttached: () => Effect.die("unexpected companion channel operation"),
              isAttached: () => Effect.die("unexpected companion channel operation"),
              detached: Stream.never,
              runtimeEvidence: () => Effect.die("unexpected companion channel operation"),
              endpoint: () => Effect.die("unexpected companion channel operation"),
              turn: () => Effect.void,
              pointer: () => Effect.die("unexpected companion channel operation"),
            },
            bindAtOpen: () => ({ _tag: "companion", hostId: "selected-mini" }),
            place: () =>
              Effect.succeed({
                _tag: "companion",
                hostId: "selected-mini",
                label: "Mini",
                capabilities: {
                  cdp: true,
                  clipboardText: true,
                  uploads: false,
                  downloads: false,
                  recording: false,
                },
              }),
            awaitCompanion: () =>
              Effect.fail(
                new CompanionRegistry.CompanionHostUnavailable({
                  hostId: "selected-mini",
                  label: "Mini",
                  state: "timeout",
                }),
              ),
            release: () => Effect.void,
          }),
        ),
        Layer.provideMerge(dependencies),
      ),
    ),
  ),
);

it.effect("tells the desktop once per thread when its agent turns start and end", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const activity = yield* PreviewAgentActivity.PreviewAgentActivity;
    const threadId = scope.thread.threadId;
    const turns = yield* Queue.unbounded<readonly [string, boolean]>();
    const record = (id: string, active: boolean) => Queue.offerUnsafe(turns, [id, active]);
    desktopTurns.on("turn", record);
    yield* Effect.addFinalizer(() => Effect.sync(() => desktopTurns.off("turn", record)));
    const endFirst = yield* activity.begin(threadId);
    // An overlapping turn on the same thread neither starts nor ends focus on its own.
    const endSecond = yield* activity.begin(threadId);
    expect(yield* Queue.take(turns)).toEqual([threadId, true]);
    yield* endFirst;
    yield* endFirst;
    expect(yield* activity.active(threadId)).toBe(true);
    yield* endSecond;
    expect(yield* Queue.take(turns)).toEqual([threadId, false]);
    expect(yield* Queue.size(turns)).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("preview_open reports its navigation timeout instead of the request budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      initialNavigation = async () => {
        throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
          name: "TimeoutError",
        });
      };

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: {
            url: "http://localhost:1337/",
            reuseExistingTab: false,
            show: false,
          },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
        timeoutMs: 15_000,
      });
      expect(error.message).toBe("Preview automation open timed out after 15000ms.");
      // The failed open returned no tabId, so its tab must not linger and block later opens.
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      expect(contexts[1]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([{ renderer: "idle", title: "Heavy page" }])(
  "navigate returns the committed page while its load event is still pending ($renderer renderer)",
  ({ renderer, title }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const titleRequested = Promise.withResolvers<void>();
        // A busy main thread never answers title(); drive its native deadline explicitly.
        page.title.mockImplementation(() => {
          titleRequested.resolve();
          return renderer === "busy"
            ? new Promise<string>(() => {})
            : Promise.resolve("Heavy page");
        });
        const heavy = "http://localhost:5173/heavy";
        const timedOut = (method: string, timeout: number | undefined) =>
          Object.assign(new Error(`${method}: Timeout ${timeout}ms exceeded.`), {
            name: "TimeoutError",
          });
        // The document commits and parses, but a stalled subresource holds back `load`.
        page.goto.mockImplementation(async (next, options) => {
          page.commit(next);
          page.emit("request", {
            url: () => next,
            isNavigationRequest: () => true,
            frame: () => page,
          });
          if (options?.waitUntil === "load") throw timedOut("page.goto", options.timeout);
        });
        page.waitForLoadState.mockImplementation(async (state, options) => {
          if (state === undefined || state === "load") {
            throw timedOut("page.waitForLoadState", options?.timeout);
          }
        });

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: heavy, timeoutMs: 4_000 },
          })
          .pipe(Effect.forkScoped);
        const titleRead = yield* Effect.raceFirst(
          Effect.promise(() => titleRequested.promise).pipe(Effect.as(true)),
          Fiber.await(result).pipe(Effect.as(false)),
        );
        if (titleRead && renderer === "busy") {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
        }
        const status = yield* Fiber.join(result);

        expect(status).toMatchObject({ url: heavy, title, loading: true });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.effect.each([
  { name: "an agent navigate", message: null },
  { name: "a viewer Reload", message: { type: "reload" } },
])("$name stops a page script that never yields before it navigates", ({ message }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = message ? yield* browser.attachViewer(viewerInput(tabId, true)) : null;
      if (viewer) yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      // As in Chrome: the hung renderer answers nothing, and a terminate reaches it only while
      // no navigation is pending.
      let stopped = false;
      const probed = Promise.withResolvers<void>();
      const navigatedAfterStop: Array<boolean> = [];
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (
            method === "Runtime.evaluate" &&
            (input as { expression: string }).expression === "0"
          ) {
            probed.resolve();
            return new Promise(() => {});
          }
          if (method === "Runtime.terminateExecution") stopped = true;
          if (method === "Page.reload") navigatedAfterStop.push(stopped);
          return send(method, input);
        });
      }
      const goto = page.goto.getMockImplementation()!;
      page.goto.mockImplementation(async (next, options) => {
        navigatedAfterStop.push(stopped);
        return goto(next, options);
      });
      for (const method of ["goBack", "goForward", "reload"] as const) {
        page[method].mockImplementation(async () => {
          navigatedAfterStop.push(stopped);
        });
      }

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = yield* (
        viewer
          ? viewer.input(message)
          : broker.invoke<PreviewAutomationStatus>({
              scope,
              tabId,
              operation: "navigate",
              input: { url: "http://localhost:5173/next", timeoutMs: 5_000 },
            })
      ).pipe(Effect.forkScoped);
      const probing = yield* Effect.raceFirst(
        Effect.promise(() => probed.promise).pipe(Effect.as(true)),
        Fiber.await(result).pipe(Effect.as(false)),
      );
      if (probing) yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_000));
      yield* Fiber.join(result);

      expect(navigatedAfterStop).toEqual([true]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.live("navigate fails when the page never commits within its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.goto.mockImplementation(async () => {
        throw Object.assign(new Error("page.goto: Timeout 4000ms exceeded."), {
          name: "TimeoutError",
        });
      });

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://10.255.255.1/", timeoutMs: 4_000 },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 4_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("preview_snapshot reports the page budget after an ARIA timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.ariaSnapshot.mockRejectedValue(
        Object.assign(new Error("locator.ariaSnapshot: Timeout 8000ms exceeded."), {
          name: "TimeoutError",
        }),
      );

      const error = yield* broker
        .invoke<PreviewAutomationSnapshot>({
          scope,
          operation: "snapshot",
          tabId,
          input: {},
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
        operation: "snapshot",
        timeoutMs: 10_000,
        outcome: "reported",
      });
      expect(error.message).toBe(
        "Preview automation snapshot timed out after 10000ms. Waiting for: accessibility tree, screenshot.",
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it("includes the page budget when the snapshot timer expires", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failure = ServerBrowserPage.snapshot({
      page: {} as Page,
      cdp: { send: () => new Promise<never>(() => {}) } as unknown as CDPSession,
      renderScale: "display",
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    }).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failure).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000 },
    });
  } finally {
    vi.useRealTimers();
  }
});

it.effect.each(["desktop" as const, undefined])(
  "explicit desktop targets ($0 runtime) fail without creating a server tab",
  (runtime) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const desktop = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "https://example.com/original",
          ...(runtime === undefined ? {} : { runtime }),
        });
        const before = yield* manager.list({ threadId: scope.thread.threadId });
        const error = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(desktop.tabId),
            operation: "open",
            input: { url: "https://example.com/replacement", open: true },
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PreviewAutomationExecutionError" });
        expect(error.message).toContain("desktop runtime");
        expect(error.message).toContain("cannot control");
        expect(yield* manager.list({ threadId: scope.thread.threadId })).toEqual(before);
        expect(contexts).toHaveLength(1);
        const reused = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { open: false },
        });
        expect(reused.tabId).toBe(tabId);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a tab the desktop does not draw is marked headless, so the desktop streams it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      desktopRendersNext = true;
      const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const headlessOf = (id: string | null) =>
        sessions.find((session) => session.tabId === id)?.headless;

      expect(headlessOf(tabId)).toBe(true);
      expect(headlessOf(desktopTab.tabId)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a tab the connected desktop never attaches warns that it lacks the desktop profile",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        desktopRendersNext = true;
        const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const headlessTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });

        expect(headlessTab.profileWarning).toContain("no T3 Code window");
        expect(desktopTab.profileWarning).toBeUndefined();

        const events = yield* (yield* Manager.PreviewManager).subscribeEvents;
        contexts[0]!.page.emit("popup", makeContext().page);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        const popup = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: event.snapshot.tabId,
          operation: "status",
          input: {},
        });
        expect(popup.profileWarning).toContain("no T3 Code window");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a server started without the desktop browser channel marks its tabs headless", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBe(true);
      expect(status.profileWarning).toBeUndefined();
    }),
  ).pipe(
    // A WSL-only desktop starts its backend without the browser fds.
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(DesktopChannel.layer),
        Layer.provideMerge(dependencies),
      ),
    ),
  ),
);

it.effect("an agent's tab the reloaded desktop dropped goes back to the desktop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const threadId = scope.thread.threadId;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/?t=1", reuseExistingTab: false, open: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      // The renderer reloads on another thread: its webview goes, and it only mounts this
      // thread's tabs again once a preview event for the thread reaches it.
      yield* Effect.promise(() => desktopDetachSubscribed.promise);
      desktopAttachesLate = true;
      desktopTabs.delete(tabId);
      desktopDetaches.emit("detach", { threadId, tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      // It is still reloading when the agent's call arrives, so it misses the first event.
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => desktopAttachWaiting.promise);
        const events = yield* manager.subscribeEvents;
        const nextForThread = Effect.gen(function* () {
          let event = yield* PubSub.take(events);
          while (event.threadId !== threadId) event = yield* PubSub.take(events);
        });
        yield* nextForThread;
        yield* nextForThread;
        desktopTabs.add(tabId);
        desktopDetaches.emit("attach", { threadId, tabId });
      }).pipe(Effect.forkScoped);

      const evaluating = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: "navigator.userAgent" },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.raceFirst(
        Fiber.join(evaluating),
        Effect.promise(() => desktopAttachWaiting.promise).pipe(
          Effect.andThen(TestClock.adjust("10 seconds")),
          Effect.andThen(Fiber.join(evaluating)),
        ),
      );
      const { sessions } = yield* manager.list({ threadId });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBeUndefined();
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

// Playwright emulates a light color scheme on every page it attaches to.
it.effect("a desktop tab left on the system appearance clears Playwright's light emulation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { context } = yield* openDesktopViewer;

      expect(context.page.emulateMedia).toHaveBeenCalledWith({ colorScheme: null });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop page that loaded before the server attached reports its loaded title", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      desktopRendersNext = true;
      desktopPageUrl = "https://example.com/loaded";
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: desktopPageUrl, reuseExistingTab: false, show: false },
      });
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated" || event.tabId !== opened.tabId) {
        event = yield* PubSub.take(events);
      }

      expect(event.snapshot.navStatus).toEqual({
        _tag: "Success",
        url: "https://example.com/loaded",
        title: "test page",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["none", "during", "after-fragment", "same-url"])(
  "Stop settles an initial navigation with its request event $0",
  (requestTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const started = Promise.withResolvers<void>();
        const committed = Promise.withResolvers<void>();
        initialNavigation = () => {
          started.resolve();
          return committed.promise;
        };
        yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
        const { tabId } = yield* manager.open({
          threadId: scope.thread.threadId,
          runtime: "server",
          url:
            requestTiming === "after-fragment"
              ? "https://example.com/pending#section"
              : "https://example.com/pending",
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* Effect.promise(() => started.promise);
        const page = contexts.at(-1)!.page;
        const request = {
          url: () => "https://example.com/pending",
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_ABORTED" }),
        };
        const cdp = contexts.at(-1)!.sessions.at(-1)!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (operation, input) => {
          if (operation === "Page.stopLoading") {
            committed.reject(new Error("net::ERR_ABORTED"));
            if (requestTiming === "during") page.emit("request", request);
          }
          return send(operation, input);
        });
        yield* viewer.input({ type: "stopLoading" });
        const stopped = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(stopped.loading).toBe(false);
        let settled = yield* PubSub.take(events);
        while (
          settled.type !== "navigated" ||
          settled.tabId !== tabId ||
          settled.snapshot.navStatus._tag !== "Idle"
        ) {
          settled = yield* PubSub.take(events);
        }
        const corrected = requestTiming === "same-url";
        using timeout = vi.spyOn(globalThis, "setTimeout");
        if (corrected) {
          page.goto.mockImplementationOnce(async () => {
            page.emit("request", request);
          });
          yield* viewer.input({ type: "navigate", url: request.url() });
        } else if (requestTiming !== "none") {
          if (requestTiming === "after-fragment") page.emit("request", request);
          page.emit("requestfailed", request);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(corrected);
        expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 5_000);
        if (!corrected) {
          const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
          expect(sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
            _tag: "Idle",
          });
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    method: "goto" as const,
    message: { type: "navigate", url: "http://10.255.255.1/" },
    abortEvent: "before",
  },
])("viewer $method Stop settles ($abortEvent, blank=$blank)", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { method, message, abortEvent } = testCase;
      const blank = "blank" in testCase;
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const page = contexts[0]!.page;
      page[method].mockImplementationOnce(() => {
        started.resolve();
        return committed.promise;
      });
      const navigation = yield* viewer.input(message).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      const cdp = contexts[0]!.sessions.at(-1)!;
      const send = cdp.send.getMockImplementation()!;
      const request = {
        url: () => "https://example.com/pending",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      const typed = Promise.withResolvers<void>();
      let cancelled = false;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Input.insertText") typed.resolve();
        if (operation === "Page.stopLoading") {
          cancelled = true;
          committed.reject(new Error("net::ERR_ABORTED"));
          if (abortEvent === "before") page.emit("requestfailed", request);
        }
        return send(operation, input);
      });
      const correction = yield* Effect.gen(function* () {
        if (!blank) yield* viewer.input({ type: "navigate", url: "http://localhost:5173/fixed" });
        yield* viewer.input({ type: "text", text: "hello" });
      }).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      // The text reaches the page while the first navigation is still uncommitted.
      yield* Effect.promise(() => typed.promise);
      expect(page.goto).toHaveBeenLastCalledWith(
        blank ? "http://10.255.255.1/" : "http://localhost:5173/fixed",
        expect.objectContaining({ waitUntil: "commit" }),
      );
      expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
        text: "hello",
      });
      page.emit("request", request);
      let loadingEvent = yield* PubSub.take(events);
      while (
        loadingEvent.type !== "navigated" ||
        loadingEvent.snapshot.navStatus._tag !== "Loading"
      ) {
        loadingEvent = yield* PubSub.take(events);
      }
      const reader = yield* browser.attachViewer(viewerInput(tabId, false));
      yield* reader.input({ type: "stopLoading" });
      expect(cancelled).toBe(false);
      if (abortEvent === "none" && !blank) committed.resolve();
      yield* viewer.input({ type: "stopLoading" });
      expect(cancelled).toBe(true);
      using timeout = vi.spyOn(globalThis, "setTimeout");
      if (abortEvent === "after") page.emit("requestfailed", request);
      expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 5_000);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
      const expectedStatus = blank ? "Idle" : "Success";
      let settled = yield* PubSub.take(events);
      while (settled.type !== "navigated" || settled.snapshot.navStatus._tag !== expectedStatus) {
        settled = yield* PubSub.take(events);
      }
      if (blank) {
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
          _tag: "Idle",
        });
      }
      if (settled.snapshot.navStatus._tag === "Success")
        expect(settled.snapshot.navStatus.url).toBe("http://localhost:5173/fixed");
      expect(page[method]).toHaveBeenCalledTimes(method === "goto" && !blank ? 2 : 1);
      yield* viewer.input({ type: "releaseControl" });
      yield* Fiber.join(navigation);
      yield* Fiber.join(correction);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([{ truncated: false }])(
  "saves a large recording as a binary download and removes its staged file (truncated: $truncated)",
  ({ truncated }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        const bytes = 8 * 1024 * 1024;
        const payload = Buffer.alloc(bytes, 0x5a);
        let stagedPath: string | undefined;
        const download = Promise.withResolvers<{ saveAs: (path: string) => Promise<void> }>();
        const sandbox = NodeVM.createContext({
          __t3Recorder: {
            frame: async () => true,
            stop: async () => ({ mimeType: "video/webm", count: 1, bytes }),
            chunk: async () => {
              throw new Error("Large recording used Base64 export");
            },
            download: () =>
              download.resolve({
                saveAs: async (path) => {
                  stagedPath = path;
                  await NodeFSP.writeFile(path, truncated ? payload.subarray(1) : payload);
                },
              }),
          },
        });
        encoderPageOverride = {
          ...makeContext().page,
          evaluate: async (script: string | ((arg: unknown) => unknown), arg?: unknown) =>
            typeof script === "function"
              ? NodeVM.runInContext(`(${script.toString()})`, sandbox)(arg)
              : undefined,
          waitForEvent: () => download.promise,
        } as unknown as Page;

        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        const stop = broker.invoke<{ path: string; sizeBytes: number }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        if (truncated) {
          expect(yield* stop.pipe(Effect.flip)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
          });
        } else {
          const artifact = yield* stop;
          expect(artifact.sizeBytes).toBe(bytes);
          expect(Buffer.from(yield* fs.readFile(artifact.path)).equals(payload)).toBe(true);
        }
        expect(stagedPath).toBeDefined();
        expect(yield* fs.exists(stagedPath!)).toBe(false);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([{ refreshFails: false, expected: "final frame" }])(
  "saves the last page state when stopping a recording ($refreshFails)",
  ({ refreshFails, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });

        const cdp = contexts[0]!.sessions[0]!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (method !== "Page.captureScreenshot") return send(method, input);
          return refreshFails
            ? Promise.reject(new Error("Page cannot capture a frame"))
            : Promise.resolve({ data: Buffer.from("final frame").toString("base64") });
        });
        const artifact = yield* broker.invoke<{ path: string }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        expect(yield* fs.readFileString(artifact.path)).toBe(expected);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("enforces provider ownership and explicit targets when a session has multiple tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/foreign" },
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(contexts[0]!.page.goto).not.toHaveBeenCalledWith(
        "http://localhost:5173/foreign",
        expect.anything(),
      );
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope: asSession("agent-b"),
        tabId,
        operation: "snapshot",
        input: {},
      });
      const foreignEvaluate = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "evaluate",
          input: { expression: "read()" },
        })
        .pipe(Effect.flip);
      expect(foreignEvaluate).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const ambiguous = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const ambiguousStop = yield* broker
        .invoke<void>({ scope, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(ambiguousStop).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const explicitStop = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(explicitStop).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation: "evaluate",
        input: { expression: "owned()" },
      });
      expect(result).toBe("evaluated");
      expect(contexts).toHaveLength(2);

      const manager = yield* Manager.PreviewManager;
      const unclaimed = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
      });
      const closeUnclaimed = yield* broker
        .invoke<void>({
          scope,
          tabId: PreviewTabId.make(unclaimed.tabId),
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(closeUnclaimed).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "unclaimedTab",
      });
      expect(closeUnclaimed.message).toBe(
        "This tab has no agent owner. Ask the user to close it in the browser panel.",
      );
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toContainEqual(
        expect.objectContaining({ tabId: unclaimed.tabId }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("drops duplicate screencast frames while still acking Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const frameA = Buffer.from("frame-A").toString("base64");
      const frameB = Buffer.from("frame-B").toString("base64");
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 2, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameB, sessionId: 3, metadata: {} });

      const delivered = (yield* Queue.takeAll(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(delivered.map((item) => item.data.toString())).toEqual(["frame-A", "frame-B"]);
      for (const item of delivered) yield* Effect.forkScoped(item.ack);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
      const ackedIds = session.send.mock.calls
        .filter(([method]) => method === "Page.screencastFrameAck")
        .map(([, payload]) => (payload as { sessionId: number }).sessionId);
      expect(ackedIds.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("sends a settle still when a duplicate frame overlaps an in-flight frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      // Frame 1 stays unacked, so Chromium may drop the changed frame after the duplicate.
      const green = Buffer.from("green").toString("base64");
      session.emit("Page.screencastFrame", { data: green, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: green, sessionId: 2, metadata: {} });
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));

      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("caps oversized viewer stills to the viewer's negotiated bounds without clip scale", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const shrunk = makeJpeg(1280, 800);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: shrunk } };
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(shrunk, "base64"))).toBe(true);
      }
      expect(viewerCdp).toBeDefined();
      const captureCall = viewerCdp!.send.mock.calls.find(
        ([method]) => method === "Page.captureScreenshot",
      );
      expect(captureCall?.[1]).not.toHaveProperty("clip");
      expect(viewerCdp!.send).toHaveBeenCalledWith(
        "Runtime.callFunctionOn",
        expect.objectContaining({
          arguments: [
            { value: oversized },
            { value: "image/jpeg" },
            { value: 1280 },
            { value: 800 },
            { value: 0.7 },
          ],
        }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "downscales sustained non-scroll high-FPS motion and restores crisp quality on settle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const session = contexts[0]!.sessions.at(-1)!;
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        session.send.mockClear();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        for (const sessionId of [1, 2, 3, 4]) {
          session.emit("Page.screencastFrame", {
            data: Buffer.from(`anim-${sessionId}`).toString("base64"),
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(33));
        }

        const screencastCalls = () =>
          session.send.mock.calls
            .filter(([method]) => method === "Page.startScreencast")
            .map(([, params]) => params);
        expect(screencastCalls()).toContainEqual({
          format: "jpeg",
          quality: 50,
          maxWidth: 640,
          maxHeight: 400,
        });

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        expect(screencastCalls().at(-1)).toEqual({
          format: "jpeg",
          quality: 70,
          maxWidth: 1280,
          maxHeight: 800,
        });
        expect(
          session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot"),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("pushes a crisp still when motion exits on slowdown and the page goes idle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const emitAndAck = Effect.fnUntraced(function* (sessionId: number, advanceMs: number) {
        session.emit("Page.screencastFrame", {
          data: Buffer.from(`slowdown-${sessionId}`).toString("base64"),
          sessionId,
          metadata: {},
        });
        const item = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((entry) => entry._tag === "frame"),
          Stream.runHead,
        );
        if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(advanceMs));
      });

      // Enter downscaled motion with zero frames in flight so mayHaveDropped stays false.
      yield* emitAndAck(1, 35);
      yield* emitAndAck(2, 35);
      yield* emitAndAck(3, 190);
      yield* emitAndAck(4, 190);
      const screencastCalls = () =>
        session.send.mock.calls
          .filter(([method]) => method === "Page.startScreencast")
          .map(([, params]) => params);
      expect(screencastCalls()).toContainEqual({
        format: "jpeg",
        quality: 50,
        maxWidth: 640,
        maxHeight: 400,
      });

      // Frame 5 arrives as motion slows (<= 2 frames in window), restoring scale=1 while still delivering a 0.5x frame.
      yield* emitAndAck(5, 1);
      expect(screencastCalls().at(-1)).toEqual({
        format: "jpeg",
        quality: 70,
        maxWidth: 1280,
        maxHeight: 800,
      });
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        false,
      );

      // Page goes idle after frame 5: settle must still capture a crisp still.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("falls back to the unshrunk still when isolated-world shrinking stalls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(505));
      const frame = yield* Fiber.join(frameFiber);
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("skips isolated-world still shrinking while a JavaScript dialog is open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      context.page.emit("dialog", {
        type: () => "alert",
        message: () => "blocked",
        defaultValue: () => "",
        accept: vi.fn(async () => {}),
        dismiss: vi.fn(async () => {}),
      });
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
      expect(
        viewerCdp?.send.mock.calls.some(([method]) => method === "Runtime.callFunctionOn"),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);
it.effect(
  "bounds still shrink wait to the remaining viewer deadline so a slow capture is not dropped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const captureEntered = Promise.withResolvers<void>();
        const finishCapture = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finishCapture.resolve()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captureEntered.resolve();
              await finishCapture.promise;
              return { data: oversized };
            }
            if (method === "Runtime.callFunctionOn") {
              return await new Promise<never>(() => {});
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        vi.setSystemTime(100_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Effect.promise(() => captureEntered.promise);
        // Capture completes at 1700ms; only 300ms remain before the 2000ms viewer deadline.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_700));
        // A backward wall-clock step must not inflate the remaining monotonic shrink budget.
        vi.setSystemTime(95_000);
        finishCapture.resolve();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(299));
        expect(frameFiber.pollUnsafe()).toBeUndefined();
        // At 2000ms the shrink fallback resolves with the original JPEG instead of dropping the frame.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        const frame = yield* Fiber.join(frameFiber);
        expect(Option.isSome(frame)).toBe(true);
        if (Option.isSome(frame)) {
          expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("discards a stale initial still that finishes after a newer live screencast frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const staleStill = makeJpeg(1280, 800);
      const liveFrame = Buffer.from("newer-live-frame").toString("base64");
      const shrinkEntered = Promise.withResolvers<void>();
      const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
      const stillCaptureCompleted = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
      );
      const originalCaptureViewport = ServerBrowserPage.captureViewport;
      const captureSpy = vi
        .spyOn(ServerBrowserPage, "captureViewport")
        .mockImplementation((...args) => {
          const promise = originalCaptureViewport(...args);
          if (args[1].format === "jpeg") {
            return promise.finally(() => {
              Deferred.doneUnsafe(stillCaptureCompleted, Exit.void);
            });
          }
          return promise;
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            shrinkEntered.resolve();
            return await finishShrink.promise;
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      yield* Effect.promise(() => shrinkEntered.promise);

      viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
      const firstFrame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(firstFrame)).toBe(true);
      if (Option.isSome(firstFrame)) {
        expect(firstFrame.value.data.toString()).toBe("newer-live-frame");
      }

      // Let the older still finish shrinking, then wait for its capture path and the tab capture
      // lock to drain before inspecting the queue.
      finishShrink.resolve({ result: { value: staleStill } });
      yield* Deferred.await(stillCaptureCompleted);
      yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
      const extraFrames = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(extraFrames).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["offer-failure", "compaction"] as const)(
  "recovers with a current still when the first live frame is dropped during initial still capture (%s)",
  (dropMode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const staleStill = makeJpeg(1280, 800);
        const recoveredStill = makeJpeg(1278, 800);
        const liveFrame = Buffer.from("dropped-first-live-frame").toString("base64");
        const shrinkEntered = Promise.withResolvers<void>();
        const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
        );
        let captures = 0;
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captures += 1;
              return { data: captures === 1 ? oversized : recoveredStill };
            }
            if (method === "Runtime.callFunctionOn") {
              shrinkEntered.resolve();
              return await finishShrink.promise;
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, true),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Effect.promise(() => shrinkEntered.promise);
        yield* Queue.clear(viewer.output);
        const output = viewer.output as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;

        if (dropMode === "offer-failure") {
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        } else {
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          // Trigger synchronous queue compaction on the full backlog, dropping the queued live frame.
          yield* viewer.input({ type: "takeControl" });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        }

        // The stale initial still finishes and is discarded; settle must deliver a recovery still.
        finishShrink.resolve({ result: { value: staleStill } });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(captures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(
            Buffer.from(recovered.value.data).equals(Buffer.from(recoveredStill, "base64")),
          ).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "pauses screencast frames while keeping an idle headless agent tab protected from idle sweep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const { browser, broker, tabId } = yield* ready;
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const viewer = yield* browser
          .attachViewer({ ...viewerInput(tabId, false), paused: true })
          .pipe(Scope.provide(viewerScope));
        const viewerCdp = contexts[0]!.sessions.at(-1)!;
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Late CDP screencast frames while paused are acked without queueing frames to the viewer.
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-frame").toString("base64"),
          sessionId: 1,
          metadata: {},
        });
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 1 });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Snapshots must not resume screencast for a paused viewer.
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());

        // Even well past the 30-minute idle cutoff, the paused viewer protects the headless tab.
        now.mockReturnValue(31 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        const alive = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(alive.available).toBe(true);
        expect(alive.tabId).toBe(tabId);

        // Resuming restarts screencast and delivers a fresh still frame.
        yield* viewer.setPaused(false);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        const resumedFrame = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(Option.isSome(resumedFrame)).toBe(true);

        // Pausing again stops screencast and suppresses subsequent frames.
        viewerCdp.send.mockClear();
        yield* viewer.setPaused(true);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.stopScreencast");
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-again").toString("base64"),
          sessionId: 2,
          metadata: {},
        });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Once the viewer actually detaches, the next idle sweep drops the idle headless tab.
        yield* Scope.close(viewerScope, Exit.void);
        now.mockReturnValue(62 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        expect(
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Effect.flip),
        ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a new frame cap restarts the screencast for the same viewer, which keeps control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const viewerCdp = contexts[0]!.sessions.at(-1)!;
      yield* Queue.clear(viewer.output);
      viewerCdp.send.mockClear();

      yield* viewer.setFrameCap(1920, 1200);
      expect(viewerCdp.send).toHaveBeenCalledWith(
        "Page.startScreencast",
        expect.objectContaining({ maxWidth: 1920, maxHeight: 1200 }),
      );
      expect(
        (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control" && item.controller !== "you",
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "pausing a controlling viewer releases held keys and mouse buttons in order while keeping control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* viewer.input({ type: "resize", width: 1000, height: 700 });
        yield* Queue.clear(viewer.output);

        const session = contexts[0]!.sessions.at(-1)!;
        const send = session.send.getMockImplementation()!;
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
        session.send.mockClear();
        let holdFirstMove = true;
        session.send.mockImplementation(async (method, input) => {
          if (
            holdFirstMove &&
            method === "Input.dispatchMouseEvent" &&
            (input as { type?: string } | undefined)?.type === "mouseMoved"
          ) {
            holdFirstMove = false;
            started.resolve();
            await finish.promise;
          }
          return send(method, input);
        });

        const running = yield* viewer
          .input({ type: "mouse", action: "move", x: 10, y: 20, button: "none", buttons: 0 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.promise(() => started.promise);

        const mouseDown = yield* viewer
          .input({ type: "mouse", action: "down", x: 40, y: 50, button: "left", buttons: 1 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const keyDown = yield* viewer
          .input({ type: "key", action: "down", key: "Shift", code: "ShiftLeft" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const pausing = yield* viewer
          .setPaused(true)
          .pipe(Effect.forkScoped({ startImmediately: true }));

        finish.resolve();
        yield* Effect.forEach([running, mouseDown, keyDown, pausing], Fiber.join);

        const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
          method.startsWith("Input.") ? [input] : [],
        );
        expect(dispatched).toEqual([
          expect.objectContaining({ type: "mouseMoved", x: 10, y: 20 }),
          expect.objectContaining({
            type: "mousePressed",
            button: "left",
            x: 40,
            y: 50,
            buttons: 1,
          }),
          expect.objectContaining({ type: "rawKeyDown", key: "Shift", code: "ShiftLeft" }),
          { type: "keyUp", key: "Shift", code: "ShiftLeft" },
          {
            type: "mouseReleased",
            button: "left",
            x: 40,
            y: 50,
            buttons: 0,
            clickCount: 1,
          },
        ]);
        expect(session.send).toHaveBeenCalledWith("Page.stopScreencast");

        // Pausing keeps the viewer attached and preserves its control ownership.
        const controlEvents = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control",
        );
        expect(controlEvents).toEqual([]);
        const blocked = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(blocked).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });

        // Resuming keeps control and requested viewport size; pausing after explicit release is idempotent.
        yield* viewer.setPaused(false);
        yield* viewer.input({
          type: "viewport",
          setting: { _tag: "freeform", width: 390, height: 844 },
        });
        yield* viewer.input({ type: "viewport", setting: { _tag: "fill" } });
        expect(contexts[0]!.page.viewportSize()).toEqual({ width: 1000, height: 700 });

        yield* viewer.input({ type: "key", action: "down", key: "Control", code: "ControlLeft" });
        yield* viewer.input({ type: "key", action: "up", key: "Control", code: "ControlLeft" });
        yield* viewer.input({
          type: "mouse",
          action: "down",
          x: 60,
          y: 70,
          button: "right",
          buttons: 2,
        });
        yield* viewer.input({
          type: "mouse",
          action: "up",
          x: 60,
          y: 70,
          button: "right",
          buttons: 0,
        });

        session.send.mockClear();
        yield* viewer.setPaused(true);
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );

        // Releasing control later must not re-emit already released keys or buttons.
        yield* viewer.input({ type: "releaseControl" });
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each(["before-settle", "after-settle"] as const)(
  "discards a stale settle still after a newer live frame and requests a fresh crisp still (%s)",
  (completionTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized1 = makeJpeg(2560, 1600);
        const oversized2 = makeJpeg(2560, 1602);
        const staleCrisp = makeJpeg(1280, 800);
        const freshCrisp = makeJpeg(1280, 801);
        const firstShrinkEntered = Promise.withResolvers<void>();
        const finishFirstShrink = Promise.withResolvers<{ result: { value: string } }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstShrink.resolve({ result: { value: staleCrisp } })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures === 1) {
              return promise.finally(() => {
                Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              return { data: settleCaptures === 1 ? oversized1 : oversized2 };
            }
            if (interceptSettle && method === "Runtime.callFunctionOn") {
              if (settleCaptures === 1) {
                firstShrinkEntered.resolve();
                return await finishFirstShrink.promise;
              }
              return { result: { value: freshCrisp } };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const emitAndAck = Effect.fnUntraced(function* (id: number, label: string) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: Buffer.from(label).toString("base64"),
            sessionId: id,
            metadata: {},
          });
          const item = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((entry) => entry._tag === "frame"),
            Stream.runHead,
          );
          if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
          return item;
        });

        // 4 rapid frames enter motion mode so settle will capture a crisp still.
        for (let id = 1; id <= 4; id += 1) {
          yield* emitAndAck(id, `motion-${id}`);
        }
        // Settle timer fires and begins the first crisp-recovery capture (blocked in shrink).
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstShrinkEntered.promise);
        expect(settleCaptures).toBe(1);

        // A newer live frame arrives while the settle still is still shrinking.
        const newerLive = yield* emitAndAck(5, "newer-live-after-settle");
        expect(Option.isSome(newerLive)).toBe(true);

        if (completionTiming === "after-settle") {
          // Settle timer after newerLive fires early while the stale capture is still running.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
          expect(settleCaptures).toBe(1);
        }

        // The older settle still completes now and must be discarded (not overwrite newerLive).
        finishFirstShrink.resolve({ result: { value: staleCrisp } });
        yield* Deferred.await(firstCaptureCompleted);

        if (completionTiming === "before-settle") {
          expect(settleCaptures).toBe(1);
          // Once the settle window after newerLive elapses, a fresh crisp still is captured and pushed.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        }

        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(settleCaptures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(Buffer.from(recovered.value.data).equals(Buffer.from(freshCrisp, "base64"))).toBe(
            true,
          );
        }
      }),
    ).pipe(Effect.provide(layer)),
);
it.effect(
  "discards an in-flight settle still when a duplicate live frame arrives before capture finishes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const firstLive = makeJpeg(1276, 800);
        const queuedLive = makeJpeg(1280, 800);
        const staleStill = makeJpeg(1278, 800);
        const firstCaptureEntered = Promise.withResolvers<void>();
        const finishFirstCapture = Promise.withResolvers<{ data: string }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        const secondCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstCapture.resolve({ data: staleStill })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const previousCaptures = settleCaptures;
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures > previousCaptures) {
              const captureNumber = settleCaptures;
              return promise.finally(() => {
                if (captureNumber === 1) {
                  Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
                } else if (captureNumber === 2) {
                  Deferred.doneUnsafe(secondCaptureCompleted, Exit.void);
                }
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              if (settleCaptures === 1) {
                firstCaptureEntered.resolve();
                return await finishFirstCapture.promise;
              }
              return { data: queuedLive };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        // Overlapping frames set mayHaveDropped so settle runs a recovery still after queuedLive.
        viewerCdp!.emit("Page.screencastFrame", { data: firstLive, sessionId: 1, metadata: {} });
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 2, metadata: {} });
        const delivered = (yield* Queue.takeAll(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(delivered).toHaveLength(2);
        for (const item of delivered) yield* Effect.forkScoped(item.ack);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstCaptureEntered.promise);
        expect(settleCaptures).toBe(1);

        // The page returns to queuedLive while the older settle capture is still in flight.
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 3, metadata: {} });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
        expect(viewerCdp!.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 3 });

        finishFirstCapture.resolve({ data: staleStill });
        yield* Deferred.await(firstCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        const framesAfterFirst = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterFirst).toEqual([]);
        expect(settleCaptures).toBe(1);

        // Additional duplicate frames stay debounced behind the settle timer instead of spinning capture retries.
        for (let sessionId = 4; sessionId <= 13; sessionId += 1) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: queuedLive,
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(50));
        }
        expect(settleCaptures).toBe(1);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Deferred.await(secondCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(settleCaptures).toBe(2);
        const framesAfterSecond = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterSecond).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);
it.effect(
  "streams to a read-only viewer without allowing takeover, input, or viewport changes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const page = contexts[0]!.page;
        page.setViewportSize.mockClear();
        const session = contexts[0]!.sessions.at(-1)!;
        session.send.mockClear();
        for (const message of [
          { type: "takeControl" },
          { type: "key", action: "down", key: "a", text: "a" },
          { type: "resize", width: 390, height: 844 },
          { type: "viewport", setting: { _tag: "freeform", width: 390, height: 844 } },
        ])
          yield* viewer.input(message);
        expect(page.setViewportSize).not.toHaveBeenCalled();
        expect(session.send.mock.calls.some(([method]) => method.startsWith("Input."))).toBe(false);
        const outputs = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.takeUntil((output) => output._tag === "frame"),
          Stream.runCollect,
        );
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "frame", data: Buffer.from("frame") }),
        );
        expect(outputs).toContainEqual(expect.objectContaining({ _tag: "viewport" }));
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "control", canOperate: false, controller: "agent" }),
        );
        const operator = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* operator.input({ type: "takeControl" });
        yield* operator.input({ type: "text", text: "typed" });
        yield* operator.input({ type: "resize", width: 390, height: 844 });
        expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
          text: "typed",
        });
        expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
        yield* operator.input({ type: "releaseControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { kind: "viewer", lateAnswer: false },
  { kind: "viewer", lateAnswer: true },
  { kind: "recording", lateAnswer: true },
  { kind: "recording", lateAnswer: false },
] as const)(
  "a $kind does not block snapshots after a stalled stop, with late answer: $lateAnswer",
  ({ kind, lateAnswer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const encoder = makeEncoderPage();
        if (kind === "viewer") {
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(viewerScope));
        } else {
          encoderPageOverride = encoder as unknown as Page;
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          encoderPageOverride = undefined;
        }
        const session = contexts[0]!.sessions.at(-1)!;
        // Keep the stop unanswered through both handoff deadlines. It either
        // answers while still attached or stays stalled until after detach.
        const stalled = Promise.withResolvers<Record<string, unknown>>();
        yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({})));
        const stops = yield* Queue.unbounded<void>();
        const resumes = yield* Queue.unbounded<void>();
        const send = session.send.getMockImplementation()!;
        let stalling = true;
        let stopPending = false;
        let startsBeforeStop = 0;
        session.send.mockImplementation((method, input) => {
          if (method === "Page.stopScreencast" && stalling) {
            stalling = false;
            stopPending = true;
            Queue.offerUnsafe(stops, undefined);
            return stalled.promise.finally(() => {
              stopPending = false;
            });
          }
          if (method === "Page.startScreencast") {
            if (stopPending) startsBeforeStop++;
            Queue.offerUnsafe(resumes, undefined);
          }
          return send(method, input);
        });
        const captures = () =>
          contexts[0]!.sessions.flatMap((item) =>
            item.send.mock.calls.filter(
              ([method, input]) =>
                method === "Page.captureScreenshot" &&
                (input as { format: string }).format === "png",
            ),
          ).length;
        const snapshot = broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const first = yield* snapshot.pipe(Effect.forkScoped);
        yield* Queue.take(stops);
        expect(captures()).toBe(0);
        // The pause gives up on the stalled session and the snapshot captures without it.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect(captures()).toBe(1);
        // Its resume waits behind the stalled stop and gives up too, releasing the tab.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect((yield* Fiber.join(first)).accessibilityTree).toEqual(expect.any(String));
        expect(startsBeforeStop).toBe(0);
        expect(yield* Queue.size(resumes)).toBe(0);
        if (lateAnswer) {
          stalled.resolve({});
          yield* Queue.take(resumes);
          // Recovery needs no additional clock advance, and the next snapshot
          // leaves the same session streaming again.
          expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
          expect(
            session.send.mock.calls
              .filter(
                ([method]) => method === "Page.stopScreencast" || method === "Page.startScreencast",
              )
              .at(-1)?.[0],
          ).toBe("Page.startScreencast");
          expect(startsBeforeStop).toBe(0);
        } else if (kind === "recording") {
          // Even cleanup acknowledgements may stall. Retiring the recording
          // must release the capture lock before any of these promises answer.
          // Let the pre-fix path finish cleanly if a failed assertion releases the stop.
          encoder.evaluate.mockResolvedValue({ mimeType: null, count: 0, bytes: 0 });
          session.detach.mockImplementation(() => stalled.promise.then(() => {}));
          encoder.close.mockImplementation(() => stalled.promise.then(() => {}));
          const started = yield* Queue.unbounded<void>();
          const agent = SessionControl.prototype.agent;
          using _started = vi.spyOn(SessionControl.prototype, "agent").mockImplementation(function <
            A,
          >(this: SessionControl, agentId: string, run: () => Promise<A>, deadlineMs?: number) {
            const invoke = agent.bind(this);
            return invoke(
              agentId,
              () => {
                const result = run();
                Queue.offerUnsafe(started, undefined);
                return result;
              },
              deadlineMs,
            );
          });
          const stopping = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Queue.take(started);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(session.detach).toHaveBeenCalledTimes(1);
          expect(encoder.close).toHaveBeenCalledTimes(1);
          const queued = yield* snapshot.pipe(Effect.forkScoped);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(yield* Fiber.join(stopping)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: {
              _tag: "PreviewAutomationExecutionError",
              message: "The recording's screencast stop timed out; the recording was discarded.",
            },
          });
          expect((yield* Fiber.join(queued)).accessibilityTree).toEqual(expect.any(String));
          expect(captures()).toBe(2);
          const retry = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip);
          expect(retry).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
          });
          stalled.resolve({});
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          // Late answers from the retired recording cannot restart its session.
          expect(yield* Queue.size(resumes)).toBe(0);
          return;
        }
        yield* Scope.close(viewerScope, Exit.void);
        expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
        expect(captures()).toBe(lateAnswer ? 3 : 2);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "takeover waits for the running agent and revokes snapshot refs before returning control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const ref = /\[ref=([^\]]+)\]/.exec(String(snapshot.accessibilityTree))![1]!;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<Record<string, unknown>>();
        const session = contexts[0]!.sessions[0]!;
        session.send.mockImplementationOnce(async () => {
          started.resolve();
          return finish.promise;
        });
        const running = yield* broker
          .invoke({ scope, tabId, operation: "evaluate", input: { expression: "pending()" } })
          .pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finish.resolve({ result: { value: "finished" } })),
        );
        yield* Effect.promise(() => started.promise);
        const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
        let control = yield* Queue.take(viewer.output);
        while (control._tag !== "control" || control.controller !== "you") {
          control = yield* Queue.take(viewer.output);
        }
        const rejected = yield* broker
          .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "racing()" } })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        finish.resolve({ result: { value: "finished" } });
        expect(yield* Fiber.join(running)).toBe("finished");
        yield* Fiber.join(takeover);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.control).toMatchObject({ owner: "human", ownedByCaller: true });
        const observed = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const observedRef = /\[ref=([^\]]+)\]/.exec(String(observed.accessibilityTree))![1]!;
        yield* viewer.input({ type: "releaseControl" });
        for (const staleRef of [ref, observedRef]) {
          const stale = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "click",
              input: { locator: `aria-ref=${staleRef}` },
            })
            .pipe(Effect.flip);
          expect(stale._tag).toBe("PreviewAutomationInvalidSelectorError");
        }
        expect(contexts[0]!.page.locator).not.toHaveBeenCalled();
        expect(
          yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "resumed()" },
          }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("reports a pending dialog without evaluating the page and resolves it explicitly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173" },
      });
      const started = Promise.withResolvers<void>();
      const resolvedEvaluation = Promise.withResolvers<Record<string, unknown>>();
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method !== "Runtime.evaluate") return send(method, input);
        started.resolve();
        return resolvedEvaluation.promise;
      });
      const blockedAction = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete row?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => resolvedEvaluation.resolve({ result: { value: true } })),
      );
      yield* Effect.promise(() => started.promise);
      // The 4,000-character cap falls between the halves of the emoji, and of the flag.
      const message = `Delete row?${" ".repeat(3_988)}😀`;
      const defaultValue = `Delete row?${" ".repeat(3_987)}🇺🇸`;
      const dialog = {
        type: () => "confirm",
        message: () => message,
        defaultValue: () => defaultValue,
        accept: vi.fn(async () => {
          resolvedEvaluation.resolve({ result: { value: true } });
        }),
        dismiss: vi.fn(async () => {}),
      };
      page.emit("dialog", dialog);
      page.title.mockClear();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog).toMatchObject({
        type: "confirm",
        message: message.slice(0, 3_999),
        defaultValue: defaultValue.slice(0, 3_998),
      });
      expect(page.title).not.toHaveBeenCalled();
      expect(dialog.dismiss).not.toHaveBeenCalled();
      const reuse = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:5173/other" },
        })
        .pipe(Effect.flip);
      expect(reuse).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      expect(yield* Fiber.join(blockedAction)).toBe(true);
      expect(dialog.accept).toHaveBeenCalledTimes(1);
      const resolved = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(resolved.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "assigns a stable dialogId across reconnects for a pending JS prompt and a new dialogId for the next prompt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const openPrompt = () => ({
          type: () => "prompt",
          message: () => "Enter token",
          defaultValue: () => "initial",
          accept: vi.fn(async () => {}),
          dismiss: vi.fn(async () => {}),
        });
        const firstDialog = openPrompt();
        page.emit("dialog", firstDialog);

        const readControlDialogId = Effect.fnUntraced(function* () {
          const viewerScope = yield* Scope.fork(yield* Effect.scope);
          const viewer = yield* browser
            .attachViewer(viewerInput(tabId, false))
            .pipe(Scope.provide(viewerScope));
          const control = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((item) => item._tag === "control"),
            Stream.runHead,
          );
          yield* Scope.close(viewerScope, Exit.void);
          expect(Option.isSome(control)).toBe(true);
          return Option.isSome(control) ? control.value.dialog?.dialogId : undefined;
        });

        const firstId = yield* readControlDialogId();
        const reconnectedId = yield* readControlDialogId();
        expect(firstId).toBeTypeOf("string");
        expect(reconnectedId).toBe(firstId);

        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: false } });
        page.emit("dialog", openPrompt());

        const secondId = yield* readControlDialogId();
        expect(secondId).toBeTypeOf("string");
        expect(secondId).not.toBe(firstId);
      }),
    ).pipe(Effect.provide(layer)),
);

const basicChallenge = {
  requestId: "auth-1",
  frameId: "main",
  resourceType: "Document",
  request: { url: "http://localhost:18914/", method: "GET", headers: {} },
  authChallenge: {
    source: "Server",
    origin: "http://localhost:18914",
    scheme: "basic",
    realm: "test",
  },
};

it.effect("an HTTP Basic challenge asks for credentials and sends them to Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const session = contexts[0]!.sessions[0]!;
      // Without handleAuthRequests, Chromium renders the 401 body and never asks.
      expect(session.send).toHaveBeenCalledWith(
        "Fetch.enable",
        expect.objectContaining({ handleAuthRequests: true }),
      );
      const signedIn = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => signedIn.resolve()));
      // Chromium holds the navigation until the challenge is answered.
      page.goto.mockImplementationOnce(async () => {
        session.emit("Fetch.authRequired", basicChallenge);
        await signedIn.promise;
      });
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:18914/" },
      });
      const pending = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(pending.dialog).toMatchObject({
        type: "auth",
        message: "http://localhost:18914 asks you to sign in. It says: test",
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      expect(pending.dialog?.authChallengeId).toBeTypeOf("string");
      yield* viewer.input({ type: "dialog", accept: false, authChallengeId: "stale" });
      expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
      yield* viewer.input({
        type: "dialog",
        accept: true,
        authChallengeId: pending.dialog?.authChallengeId,
        username: "tester",
        password: "hunter2",
      });
      expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
        requestId: "auth-1",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "tester",
          password: "hunter2",
        },
      });
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({ _tag: "control", dialog: null }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab with an unsaved-changes guard still closes it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      // A profile context is shared, so closing the tab cannot fall back to closing its context.
      const reportProfiles = yield* browser.profileReporter;
      yield* reportProfiles({
        profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
        defaultProfileId: "profile-work",
      });
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "profile-work" },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      const page = contexts[0]!.page;
      page.beforeUnload = "guard";
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      // The mock raises the dialog inside `close`, so an unanswered guard leaves the page open here.
      expect(page.beforeUnloadDialog).not.toBeNull();
      expect(page.beforeUnloadDialog!.accept).toHaveBeenCalledTimes(1);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab whose renderer crashes stays open instead of vanishing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const url = `https://example.com/app?${"a".repeat(3000)}`;
      contexts[0]!.page.commit(url);
      yield* Effect.promise(() => contexts[0]!.page.emitAsync("crash"));
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.loadError).toEqual({
        url: url.slice(0, 2048),
        code: -2,
        description: "Page crashed",
      });
      // The crashed page cannot load anything again, so Reload goes to the page that replaced it.
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "reload" });
      expect(contexts[1]!.page.goto).toHaveBeenCalledWith(url, expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("the owner can close a tab while an agent action waits on its dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<Record<string, unknown>>();
      contexts[0]!.sessions[0]!.send.mockImplementationOnce(async () => {
        started.resolve();
        return finish.promise;
      });
      page.on("close", () => finish.resolve({ result: { value: "closed" } }));
      const running = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finish.resolve({ result: { value: "cleanup" } })),
      );
      yield* Effect.promise(() => started.promise);
      page.emit("dialog", {
        type: () => "confirm",
        message: () => "Delete?",
        defaultValue: () => "",
        accept: vi.fn(),
        dismiss: vi.fn(),
      });
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(page.close).not.toHaveBeenCalled();
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(yield* Fiber.join(running)).toBe("closed");
      expect(page.close).toHaveBeenCalled();
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(0);
      const afterClose = yield* broker
        .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "late()" } })
        .pipe(Effect.flip);
      expect(afterClose._tag).toBe("PreviewAutomationTabNotFoundError");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup becomes the agent's own tab and keeps its opener page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const opener = contexts[0]!.page;
      const popup = makeContext();
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      opener.emit("popup", popup.page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened" || event.tabId === tabId) event = yield* PubSub.take(events);
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      const popupTab = sessions.find((session) => session.tabId !== tabId)!;
      const opened = sessions.find((session) => session.tabId === tabId)!;
      expect(popupTab).toMatchObject({ automationOwner: opened.automationOwner, reveal: false });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.selectedClient?.runtimeIdentity).toBeNull();
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId }),
          expect.objectContaining({ tabId: popupTab.tabId, openerTabId: tabId }),
        ]),
      );
      expect(opener.goto).not.toHaveBeenCalled();
      expect(opener.close).not.toHaveBeenCalled();
      yield* Effect.promise(() => popup.page.close());
      let closed = yield* PubSub.take(events);
      while (closed.type !== "closed" || closed.tabId !== popupTab.tabId) {
        closed = yield* PubSub.take(events);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab opened to a file the browser cannot show reports the file to download", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const request = { url: () => pdf, method: () => "GET", isNavigationRequest: () => true };
      page.emit("requestfailed", {
        ...request,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        delete: async () => {
          // A new navigation during cleanup must not erase the settled download status.
          page.emit("request", {
            url: () => "https://example.com/next",
            method: () => "GET",
            isNavigationRequest: () => true,
            frame: () => page,
          });
        },
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      written.resolve();
      const received = [];
      let status;
      do {
        status = yield* PubSub.take(events);
        received.push(status);
      } while (
        status.type !== "navigated" ||
        status.snapshot.navStatus._tag !== "Loading" ||
        status.snapshot.navStatus.url !== "https://example.com/next"
      );
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "failed",
          url: pdf,
          download: { id: expect.any(String), fileName: "paper.pdf" },
        }),
      );
      expect((yield* Queue.clear(viewer.output)).some((item) => item._tag === "download")).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a late failure from a request that predates tracking leaves a newer navigation loading",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const navigation = (url: string) => ({
          url: () => url,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        });
        page.emit("request", navigation("https://example.com/next"));
        // A popup's first request can start before the tab listens for requests.
        page.emit("requestfailed", navigation("https://example.com/first"));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a request whose frame is not available yet is not a main navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const frameless = {
        url: () => "https://example.com/early",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => {
          throw new Error("Frame for this navigation request is not available");
        },
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      expect(() => page.emit("request", frameless)).not.toThrow();
      const statusAfterRequest = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(statusAfterRequest.loading).toBe(false);
      expect(() => page.emit("requestfailed", frameless)).not.toThrow();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "hover burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, (_, x) => ({
        type: "mouse",
        action: "move",
        x,
        buttons: 0,
        button: "none",
      })),
      { type: "mouse", action: "down", x: 119, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 119, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 119 },
      { type: "mousePressed", x: 119 },
      { type: "mouseReleased", x: 119 },
    ],
  },
  {
    name: "wheel burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, () => ({
        type: "wheel",
        x: 100,
        y: 200,
        deltaX: 0,
        deltaY: 12,
      })),
      { type: "mouse", action: "down", x: 100, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 100, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseWheel", x: 100, y: 200, deltaX: 0, deltaY: 1440 },
      { type: "mousePressed", x: 100 },
      { type: "mouseReleased", x: 100 },
    ],
  },
  {
    name: "modifier changes and drag points",
    inputs: [
      { type: "mouse", action: "move", x: 1, buttons: 0, button: "none" },
      { type: "mouse", action: "move", x: 2, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "move", x: 3, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "down", x: 3, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 4, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 5, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 5, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 1, modifiers: 0 },
      { type: "mouseMoved", x: 3, modifiers: 2 },
      { type: "mousePressed", x: 3 },
      { type: "mouseMoved", x: 4 },
      { type: "mouseMoved", x: 5 },
      { type: "mouseReleased", x: 5 },
    ],
  },
])("orders streamed input correctly for $name", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const session = contexts[0]!.sessions.at(-1)!;
      const send = session.send.getMockImplementation()!;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
      session.send.mockClear();
      session.send.mockImplementationOnce(async (method, input) => {
        started.resolve();
        await finish.promise;
        return send(method, input);
      });
      const running = yield* viewer
        .input({ type: "mouse", action: "move", x: -1, button: "none", buttons: 0 })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.promise(() => started.promise);
      const waiting = yield* Effect.forEach(testCase.inputs, (input) =>
        viewer.input(input).pipe(Effect.forkScoped({ startImmediately: true })),
      );
      finish.resolve();
      yield* Effect.forEach([running, ...waiting], Fiber.join);
      const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
        method.startsWith("Input.") ? [input] : [],
      );
      expect(dispatched).toHaveLength(testCase.expected.length);
      expect(dispatched).toMatchObject(testCase.expected);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("only the controlling viewer's copy and cut keys reach its clipboard", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const clipboard = (queue: typeof viewer.output) =>
        Queue.clear(queue).pipe(
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      pageCopy = "unprompted";
      yield* viewer.input({ type: "mouse", action: "move", x: 10, y: 10 });
      yield* viewer.input({ type: "wheel", x: 10, y: 10, deltaY: 40 });
      yield* viewer.input({ type: "key", action: "down", key: "v", code: "KeyV", modifiers: 4 });
      yield* viewer.input({ type: "unknown" });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      keyCopy = "copied";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      const cdp = contexts[0]!.sessions.at(-1)!;
      expect(cdp.send).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({ key: "c", commands: ["copy"] }),
      );
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "copied" }]);
      keyCopy = "cut";
      yield* viewer.input({ type: "key", action: "down", key: "x", code: "KeyX", modifiers: 2 });
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "cut" }]);
      pageCopy = "left over";
      keyCopy = "";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      expect(yield* clipboard(watcher.output)).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([false])(
  "a page download is saved, offered to the controller, and listed for the agent (delete fails: %s)",
  (deleteFails) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* Queue.clear(viewer.output);
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        const released = Promise.withResolvers<void>();
        page.emit("download", {
          failure: async () => null,
          delete: async () => {
            try {
              if (deleteFails) throw new Error("context closed");
              await NodeFSP.rm(original);
            } finally {
              released.resolve();
            }
          },
          saveAs: (path: string) => NodeFSP.copyFile(original, path),
          suggestedFilename: () => "report.csv",
          url: () => 'data:text/csv;charset="a,b",a b\'c',
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        expect(offered).toMatchObject({ _tag: "download", fileName: "report.csv", sizeBytes: 3 });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(deleteFails);
        const file = yield* browser.openDownload({
          threadId: scope.thread.threadId,
          tabId,
          downloadId: offered.id,
        });
        expect(Option.isSome(file) && file.value.fileName).toBe("report.csv");
        expect(yield* fs.readFileString(Option.getOrThrow(file).path)).toBe("a,b");
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(Option.getOrThrow(file).path)).mode & 0o777).toBe(0o600);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({
            fileName: "report.csv",
            sizeBytes: 3,
            url: "data:text/csv,…",
          }),
        ]);
        expect(
          Option.isNone(
            yield* browser.openDownload({
              threadId: scope.thread.threadId,
              tabId,
              downloadId: "guess",
            }),
          ),
        ).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          const folder = (yield* Path.Path).dirname(Option.getOrThrow(file).path);
          yield* fs.chmod(folder, 0o755);
          page.emit("download", {
            failure: async () => null,
            delete: async () => {},
            saveAs: (path: string) => NodeFSP.writeFile(path, "c"),
            suggestedFilename: () => "again.csv",
            url: () => "https://example.test/again.csv",
          });
          let again = yield* Queue.take(viewer.output);
          while (again._tag !== "download") again = yield* Queue.take(viewer.output);
          expect((yield* fs.stat(folder)).mode & 0o777).toBe(0o700);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a tab showing a data: page reports its URL without the content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const sibling = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      yield* Effect.promise(() => contexts[1]!.page.goto("data:text/html,<p>SIBLING-SECRET</p>"));
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.promise(() => contexts[0]!.page.goto("data:text/html,<p>SECRET-KEY</p>"));
      let event = yield* PubSub.take(events);
      while (
        event.type !== "navigated" ||
        event.tabId !== tabId ||
        event.snapshot.navStatus._tag !== "Success"
      ) {
        event = yield* PubSub.take(events);
      }
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(event.snapshot.navStatus).toMatchObject({ url: "data:text/html,…" });
      expect(status.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === sibling.tabId)?.url).toBe(
        "data:text/html,…",
      );
      expect(JSON.stringify([event, status])).not.toContain("SECRET-KEY");
      expect(JSON.stringify([event, status])).not.toContain("SIBLING-SECRET");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a restarted server removes the previous run's downloads and keeps its profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previousTab = path.join(stateDir, "server-browser", "downloads", "previous-tab");
      const profile = path.join(stateDir, "server-browser", "profiles", "default");
      yield* fs.makeDirectory(previousTab, { recursive: true });
      yield* fs.makeDirectory(profile, { recursive: true });
      yield* fs.writeFileString(path.join(previousTab, "report.csv"), "a,b");
      yield* fs.writeFileString(path.join(profile, "Preferences"), "{}");

      yield* Layer.build(ServerBrowser.layer);

      expect(yield* fs.exists(previousTab)).toBe(false);
      expect(yield* fs.readFileString(path.join(profile, "Preferences"))).toBe("{}");
    }),
  ).pipe(Effect.provide(dependencies)),
);

it.effect("a page's file picker goes to the controller and takes its uploaded files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles,
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ multiple: false, accept: ".csv" });
      const file = (name: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(name) });
      const answer = (chooserId: string) =>
        browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId,
          files: [file("a.csv"), file("b.csv")],
        });
      expect(yield* answer("other")).toBe(false);
      expect(yield* answer(offered.id)).toBe(true);
      expect(setFiles).toHaveBeenCalledExactlyOnceWith([file("a.csv")]);
      let closed = yield* Queue.take(viewer.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
      expect(closed.id).toBe(offered.id);
      expect(yield* answer(offered.id)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

/** A controlling viewer on a real Chromium page; `click` presses and releases at a point. */
const realSelectPage = (html: string) =>
  Effect.gen(function* () {
    const chromiumBrowser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ headless: true })),
      (launched) => Effect.promise(() => launched.close()),
    );
    const context = yield* Effect.promise(() => chromiumBrowser.newContext());
    realContextOverride = context;
    const { browser, tabId } = yield* ready;
    const page = context.pages()[0]!;
    yield* Effect.promise(() => page.setContent(html));
    const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
    yield* viewer.input({ type: "takeControl" });
    yield* Queue.clear(viewer.output);
    const click = (x: number, y: number, modifiers = 0) =>
      Effect.gen(function* () {
        const press = { type: "mouse", button: "left", x, y, clickCount: 1, modifiers };
        yield* viewer.input({ ...press, action: "down", buttons: 1 });
        yield* viewer.input({ ...press, action: "up", buttons: 0 });
      });
    const output = (tag: string) =>
      Queue.clear(viewer.output).pipe(
        Effect.map((items) => items.filter((item) => (item as { _tag: string })._tag === tag)),
      ) as Effect.Effect<Array<{ _tag: string; id: string; options?: unknown }>>;
    const evaluate = (expression: string) => Effect.promise(() => page.evaluate(expression));
    return { page, viewer, click, output, evaluate };
  });

it.live("a click on a native select offers its options to the viewer and takes its choice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Chromium draws the select popup outside the page, so the screencast never shows it.
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 60px; width: 200px; height: 30px">
          <option>One</option><option disabled>Two</option><option selected>Three</option>
          <option>${"a".repeat(149)}😀</option>
        </select>
        <script>
          for (const type of ["input", "change"])
            document.querySelector("select").addEventListener(type, () => {
              document.body.dataset.events = (document.body.dataset.events ?? "") + type + " ";
            });
        </script>`,
      );
      yield* click(140, 75);
      const offers = yield* output("selectMenu");
      expect(offers, "the viewer is offered the select's options").toEqual([
        {
          _tag: "selectMenu",
          id: expect.any(String),
          options: [
            { label: "One", disabled: false },
            { label: "Two", disabled: true },
            { label: "Three", disabled: false },
            { label: "a".repeat(149), disabled: false },
          ],
          selectedIndex: 2,
          x: 40,
          y: 60,
          width: 200,
          height: 30,
        },
      ]);
      expect(
        yield* evaluate(`document.querySelector("select").matches(":open")`),
        "the native picker stays closed",
      ).toBe(false);
      const chosen = () =>
        evaluate(
          `({ value: document.querySelector("select").value, events: document.body.dataset.events ?? "" })`,
        );
      yield* viewer.input({ type: "selectMenu", id: "unknown", index: 0 });
      expect(yield* chosen()).toEqual({ value: "Three", events: "" });
      yield* viewer.input({ type: "selectMenu", id: offers[0]!.id, index: 0 });
      expect(yield* chosen()).toEqual({ value: "One", events: "input change " });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop tab reports the size the desktop draws after a resize", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const failReads = () => Promise.reject(new Error("Cannot find context with specified id"));
      desktopSizeAnswer = failReads;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      const { context } = desktopConnections.at(-1)!;
      const cdp = context.sessions[0]!;
      const events = yield* manager.subscribeEvents;
      const status = broker
        .invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} })
        .pipe(Effect.map((result) => result.viewport));
      // The desktop draws the new size once the session update reaches it.
      const resize = (input: Record<string, unknown>, width: number, height: number) =>
        Effect.gen(function* () {
          const result = yield* broker
            .invoke<PreviewAutomationResizeResult>({ scope, tabId, operation: "resize", input })
            .pipe(Effect.forkScoped);
          let event = yield* PubSub.take(events);
          while (event.type !== "resized" || event.tabId !== tabId) {
            event = yield* PubSub.take(events);
          }
          Object.assign(context.cssViewport, { width, height });
          yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
          return (yield* Fiber.join(result)).viewport;
        });

      // A size no read measured after the resize is unknown, never a default or the last one.
      expect(
        yield* resize({ mode: "freeform", width: 900, height: 600 }, 900, 600),
      ).toBeUndefined();
      // A hidden guest takes the new size only while the desktop paints it, which a capture asks for.
      expect(cdp.send).toHaveBeenCalledWith(
        "Page.captureScreenshot",
        expect.objectContaining({ clip: expect.anything() }),
      );
      desktopSizeAnswer = null;
      expect(yield* resize({ mode: "freeform", width: 1280, height: 760 }, 1280, 760)).toEqual({
        width: 1280,
        height: 760,
      });
      desktopSizeAnswer = failReads;
      expect(yield* status).toEqual({ width: 1280, height: 760 });
      expect(
        yield* resize({ mode: "freeform", width: 1000, height: 700 }, 1000, 700),
      ).toBeUndefined();
      desktopSizeAnswer = null;
      // A page can keep another size than the fixed one asked for; both report the page's.
      expect(yield* resize({ mode: "freeform", width: 844, height: 390 }, 560, 760)).toEqual({
        width: 560,
        height: 760,
      });
      expect(yield* status).toEqual({ width: 560, height: 760 });
      const unpainted = Promise.withResolvers<void>();
      heldStill = () => unpainted.promise;
      // Fill asks for no size, so a page that keeps its size without a resize is not undrawn.
      const kept = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(Effect.forkScoped);
      let keptEvent = yield* PubSub.take(events);
      while (keptEvent.type !== "resized" || keptEvent.tabId !== tabId) {
        keptEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(kept)).viewport).toEqual({ width: 560, height: 760 });
      // A desktop that never draws the new size, such as a minimized window, fails the resize.
      const undrawn = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let undrawnEvent = yield* PubSub.take(events);
      while (undrawnEvent.type !== "resized" || undrawnEvent.tabId !== tabId) {
        undrawnEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(undrawn))).toBe(true);
      // The same size again still waits for a draw rather than reporting the old size.
      const retried = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let retriedEvent = yield* PubSub.take(events);
      while (retriedEvent.type !== "resized" || retriedEvent.tabId !== tabId) {
        retriedEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(retried))).toBe(true);
      heldStill = null;
      unpainted.resolve();
      expect(yield* resize({ mode: "fill" }, 1234, 700)).toEqual({ width: 1234, height: 700 });
      // No page resize or load since that read, so status answers without reading again.
      let reads = 0;
      desktopSizeAnswer = async () => {
        reads += 1;
        return { result: { value: { width: 1, height: 1 } } };
      };
      expect(yield* status).toEqual({ width: 1234, height: 700 });
      expect(reads).toBe(0);
      // A status during a read waits for it rather than answer the size before it.
      const pending = yield* Queue.unbounded<PromiseWithResolvers<Record<string, unknown>>>();
      const heldAnswer = () => {
        const read = Promise.withResolvers<Record<string, unknown>>();
        Queue.offerUnsafe(pending, read);
        return read.promise;
      };
      desktopSizeAnswer = heldAnswer;
      const answer = (width: number, height: number) => ({ result: { value: { width, height } } });
      const refill = broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(
          Effect.map((result) => result.viewport),
          Effect.forkScoped,
        );
      // Status reads the URL just before it picks the size.
      const url = context.page.url();
      using urlRead = vi.spyOn(context.page, "url");
      const startStatus = Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        urlRead.mockImplementationOnce(() => {
          started.resolve();
          return url;
        });
        const fiber = yield* Effect.forkScoped(status);
        yield* Effect.promise(() => started.promise);
        return fiber;
      });
      const filled = yield* refill;
      const read = yield* Queue.take(pending);
      const during = yield* startStatus;
      read.resolve(answer(1100, 650));
      expect(yield* Fiber.join(during)).toEqual({ width: 1100, height: 650 });
      expect(yield* Fiber.join(filled)).toEqual({ width: 1100, height: 650 });
      // A page resize during that read makes its answer old: status reads again, and the
      // resize result has no size.
      const outdated = yield* refill;
      const oldRead = yield* Queue.take(pending);
      const later = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
      desktopSizeAnswer = async () => answer(1000, 600);
      oldRead.resolve(answer(1100, 650));
      expect(yield* Fiber.join(later)).toEqual({ width: 1000, height: 600 });
      expect(yield* Fiber.join(outdated)).toBeUndefined();
      // So does a load during that read, which may have measured the page before it.
      desktopSizeAnswer = heldAnswer;
      const reloaded = yield* refill;
      const pageRead = yield* Queue.take(pending);
      const navigated = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.loadEventFired"));
      desktopSizeAnswer = async () => answer(900, 560);
      pageRead.resolve(answer(1000, 600));
      expect(yield* Fiber.join(navigated)).toEqual({ width: 900, height: 560 });
      expect(yield* Fiber.join(reloaded)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("tells a desktop tab's viewers when the desktop closes a dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { viewer, context, cdp } = yield* openDesktopViewer;
      context.page.emit("dialog", {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: async () => undefined,
        dismiss: async () => undefined,
      });
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({
          _tag: "control",
          dialog: expect.objectContaining({ type: "beforeunload" }),
        }),
      );
      // The person at the desktop answered it there, so no viewer did.
      yield* Effect.promise(() => cdp.emitAsync("Page.javascriptDialogClosed"));
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({ _tag: "control", dialog: null }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a stalled desktop viewer still gets its size, control and reconnect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId, viewer, context, resize } = yield* openDesktopViewer;
      const output =
        viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
      // Ready once the sizes measured on attach and on a first resize both arrived.
      yield* resize(1920, 1080);
      expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
        "1920x1080",
        "1920x1080",
      ]);
      yield* Effect.promise(() => desktopDetachSubscribed.promise);
      yield* viewer.input({ type: "takeControl" });
      context.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles: vi.fn(async () => {}),
      });
      let chooser = yield* Queue.take(viewer.output);
      while (chooser._tag !== "fileChooser") chooser = yield* Queue.take(viewer.output);
      yield* Queue.clear(viewer.output);
      // A resize compacts a full backlog but keeps control, the open picker and
      // one-time notifications in order.
      yield* viewer.input({ type: "takeControl" });
      const notifications: Array<ServerBrowser.ServerBrowserViewerOutput> = [
        { _tag: "fileChooserClosed", id: "chooser-0" },
        { _tag: "popup", tabId: "popup-1" },
        { _tag: "download", id: "download-1", fileName: "report.csv", sizeBytes: 3 },
        { _tag: "clipboard", text: "copied" },
      ];
      for (const item of notifications) Queue.offerUnsafe(output, item);
      let acked = stallViewer(viewer);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        chooser,
        ...notifications,
        expect.objectContaining({ _tag: "control", controller: "you" }),
        { _tag: "viewport", width: 1000, height: 600 },
      ]);
      yield* acked;
      // A control change keeps only the newest size.
      yield* resize(900, 500);
      yield* resize(1200, 700);
      acked = stallViewer(viewer);
      yield* viewer.input({ type: "releaseControl" });
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        expect.objectContaining({ _tag: "control", controller: "unclaimed" }),
        { _tag: "viewport", width: 1200, height: 700 },
      ]);
      yield* acked;
      // Notifications that no longer fit go oldest first, never the size.
      let copies = 0;
      while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `copy ${copies}` })) copies++;
      yield* resize(1000, 600);
      const compacted = yield* Queue.takeAll(viewer.output);
      expect(compacted.at(0)).toEqual({ _tag: "clipboard", text: "copy 1" });
      expect(compacted.at(-1)).toEqual({ _tag: "viewport", width: 1000, height: 600 });
      // The desktop takes the page back; a resize after it cannot bury the reconnect.
      acked = stallViewer(viewer);
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([{ _tag: "reconnect" }]);
      yield* acked;
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("the tab the desktop shows is visible and picked for agents without a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const openDesktopTab = Effect.fn("openDesktopTab")(function* (url: string) {
        desktopRendersNext = true;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url,
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
        return tabId;
      });
      const recentTab = yield* openDesktopTab("http://localhost:5173/recent");
      const shownTab = yield* openDesktopTab("http://localhost:5173/shown");
      // Opened first and used last, so recency or insertion order alone picks it.
      yield* broker.invoke({ scope, tabId: recentTab, operation: "status", input: {} });

      shownDesktopTabs.add(shownTab);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "status",
        input: {},
      });
      expect(status).toMatchObject({
        tabId: shownTab,
        visible: true,
        tabs: [
          expect.objectContaining({ tabId: recentTab, visible: false }),
          expect.objectContaining({ tabId: shownTab, visible: true }),
        ],
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "agents read a human's tab with no arguments and act on it only while nobody drives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "http://localhost:5173/mine",
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
        });
        expect(status).toMatchObject({
          tabId,
          control: { owner: "human", ownedByCaller: false },
        });
        expect(status.tabs).toEqual([
          expect.objectContaining({ tabId, owner: "human", ownedByCaller: false, visible: true }),
        ]);
        const evaluated = yield* broker
          .invoke<void>({ scope, operation: "evaluate", input: { expression: "read()" } })
          .pipe(Effect.flip);
        expect(evaluated).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const refused = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: "http://localhost:5173/agent" },
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* viewer.input({ type: "releaseControl" });
        const released = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(released.control).toMatchObject({ owner: "unclaimed", ownedByCaller: false });
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/agent" },
        });
        expect(contexts[0]!.page.goto).toHaveBeenCalledWith(
          "http://localhost:5173/agent",
          expect.anything(),
        );
        yield* viewer.input({ type: "takeControl" });
        const retaken = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(retaken).toMatchObject({ reason: "humanControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("preview_open reports a tab it shows as visible once the client attaches", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      // Like a real client, the stream attaches asynchronously after the reveal request arrives.
      yield* Effect.gen(function* () {
        let event;
        do event = yield* PubSub.take(events);
        while (event.type !== "navigated" || !event.snapshot.revealRequest);
        yield* browser.attachViewer(viewerInput(event.tabId, false)).pipe(Effect.forkScoped);
      }).pipe(Effect.forkScoped);

      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: true },
      });

      expect(opened.visible).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("browser automation stays available without an open tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const emptyScope = {
        ...scope,
        thread: { ...scope.thread, threadId: ThreadId.make("empty-browser-thread") },
      };
      const empty = yield* broker.invoke<PreviewAutomationStatus>({
        scope: emptyScope,
        operation: "status",
        input: {},
      });
      expect(empty).toMatchObject({ available: true, visible: false, tabId: null });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      const closed = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(closed).toMatchObject({ available: true, visible: false, tabId: null });
      expect(contexts).toHaveLength(1);
      const reopened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { open: false },
      });
      expect(reopened.available).toBe(true);
      expect(reopened.tabId).not.toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a session's own tab stays its default while other sessions' tabs are listed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId, owner: "agent", ownedByCaller: true }),
          expect.objectContaining({ tabId: other.tabId, owner: "agent", ownedByCaller: false }),
        ]),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "preview_open picks a reported profile by id or name and defaults to the reported one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const reportProfiles = yield* browser.profileReporter;
        yield* reportProfiles({
          profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
          defaultProfileId: "profile-work",
        });
        const openWith = (profileId?: string) =>
          broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              reuseExistingTab: false,
              show: false,
              ...(profileId === undefined ? {} : { profileId }),
            },
          });
        const byDefault = yield* openWith();
        const byName = yield* openWith("WORK");
        const byId = yield* openWith("incognito");
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        const profileOf = (tabId: string | null) =>
          sessions.find((session) => session.tabId === tabId)?.profileId;
        expect(profileOf(byDefault.tabId)).toBe("profile-work");
        expect(profileOf(byName.tabId)).toBe("profile-work");
        expect(profileOf(byId.tabId)).toBe("incognito");
        expect(contextRequests).toEqual([
          { profileId: "profile-work", isolated: false },
          { profileId: "profile-work", isolated: false },
          { profileId: "incognito", isolated: true },
        ]);
        expect(byDefault).toMatchObject({
          defaultProfileId: "profile-work",
          profiles: [
            { id: "default", name: "Default" },
            { id: "incognito", name: "Incognito", incognito: true },
            { id: "profile-work", name: "Work" },
          ],
        });
        const unknown = yield* openWith("Personal").pipe(Effect.flip);
        expect(unknown).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason:
            'No browser profile is named "Personal". Use one of: Default (id default), Incognito (id incognito), Work (id profile-work).',
        });
      }),
    ).pipe(Effect.provide(layer)),
);

// Holds the next profile save at its temp-file cleanup, after the rename, until released.
const gateSaveCleanup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cleanupStarted = yield* Deferred.make<void>();
  const releaseCleanup = yield* Deferred.make<void>();
  let paused = false;
  return {
    cleanupStarted,
    releaseCleanup,
    pauseNext: () => {
      paused = true;
    },
    fs: FileSystem.FileSystem.of({
      ...fs,
      remove: (target, options) =>
        fs.remove(target, options).pipe(
          Effect.tap(() => {
            if (!paused) return Effect.void;
            paused = false;
            return Deferred.succeed(cleanupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup)),
            );
          }),
        ),
    }),
  };
});

it.effect(
  "an agent opens a reported profile after a restart, before any client reports again",
  () =>
    Effect.gen(function* () {
      const gate = yield* gateSaveCleanup;
      const persistent = (name: string) =>
        ({ id: `profile-${name.toLowerCase()}`, name, kind: "persistent" }) as const;
      // Together the two clients report more profiles than one report may hold.
      const fromA = [
        persistent("Work"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`A${n}`)),
      ];
      const fromB = [
        persistent("Shared"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`B${n}`)),
      ];
      yield* Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const clientA = yield* Scope.make();
        const reportFromA = yield* browser.profileReporter.pipe(
          Effect.provideService(Scope.Scope, clientA),
        );
        const reportFromB = yield* browser.profileReporter;
        const reportFromC = yield* browser.profileReporter;
        yield* reportFromA({ profiles: fromA, defaultProfileId: "profile-work" });
        gate.pauseNext();
        const savingB = yield* reportFromB({
          profiles: fromB,
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        // A save that ends without reaching the gate fails the test instead of hanging it.
        yield* Effect.raceFirst(
          Deferred.await(gate.cleanupStarted),
          Fiber.join(savingB).pipe(
            Effect.andThen(Effect.die("save finished before the cleanup gate")),
          ),
        );
        // C's save waits behind B's while the client that reported Work disconnects, as at shutdown.
        const savingC = yield* reportFromC({
          profiles: [],
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Scope.close(clientA, Exit.void);
        yield* Deferred.succeed(gate.releaseCleanup, undefined);
        yield* Fiber.join(savingB);
        yield* Fiber.join(savingC);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.fresh(ServerBrowser.layer).pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, gate.fs)),
          ),
        ),
      );

      const restarted = yield* Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* ServerBrowser.ServerBrowser;
        yield* Effect.yieldNow;
        return yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId: "Work" },
        });
      }).pipe(Effect.provide(Layer.fresh(ServerBrowser.layer)));

      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      expect(restarted.tabs).toMatchObject([{ profileId: "profile-work" }]);
      expect(restarted).toMatchObject({
        defaultProfileId: "profile-shared",
        profiles: [
          { id: "default", name: "Default" },
          { id: "incognito", name: "Incognito", incognito: true },
          ...[...fromA, ...fromB].map(({ id, name }) => ({ id, name })),
        ],
      });
    }).pipe(Effect.provide(dependencies)),
);

it.effect("warns at startup about a saved profile catalog it cannot read or decode", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const savedPath = path.join(stateDir, "server-browser", "reported-profiles.json");
    const startupWarnings = (saved: "missing" | "empty" | "invalid" | "unreadable") =>
      Effect.gen(function* () {
        const messages: string[] = [];
        yield* fs.remove(savedPath, { recursive: true, force: true });
        yield* fs.makeDirectory(path.dirname(savedPath), { recursive: true });
        if (saved === "empty") yield* fs.writeFileString(savedPath, "");
        if (saved === "invalid") yield* fs.writeFileString(savedPath, "{");
        if (saved === "unreadable") yield* fs.makeDirectory(savedPath);
        const logger = Logger.make(({ message }) => {
          messages.push(String(message));
        });
        yield* ServerBrowser.ServerBrowser.pipe(
          Effect.provide(
            Layer.fresh(ServerBrowser.layer).pipe(
              Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
            ),
          ),
        );
        return messages.filter((message) => message.includes("saved browser profiles"));
      });

    expect(yield* startupWarnings("missing")).toEqual([]);
    expect(yield* startupWarnings("empty")).toEqual([]);
    expect(yield* startupWarnings("invalid")).toEqual([
      expect.stringContaining("ignoring invalid saved browser profiles"),
    ]);
    expect(yield* startupWarnings("unreadable")).toEqual([
      expect.stringContaining("failed to read saved browser profiles"),
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("a report interrupted while an earlier save holds the lock is still saved", () =>
  Effect.gen(function* () {
    const gate = yield* gateSaveCleanup;
    const work = { id: "profile-work", name: "Work", kind: "persistent" } as const;
    const late = { id: "profile-late", name: "Late", kind: "persistent" } as const;
    yield* Effect.gen(function* () {
      const report = yield* (yield* ServerBrowser.ServerBrowser).profileReporter;
      gate.pauseNext();
      const saving = yield* report({ profiles: [work], defaultProfileId: "profile-work" }).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Effect.raceFirst(
        Deferred.await(gate.cleanupStarted),
        Fiber.join(saving).pipe(
          Effect.andThen(Effect.die("save finished before the cleanup gate")),
        ),
      );
      // The client disconnects while its report waits for the save in progress.
      const waiting = yield* report({
        profiles: [work, late],
        defaultProfileId: "profile-late",
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      waiting.interruptUnsafe();
      yield* Deferred.succeed(gate.releaseCleanup, undefined);
      yield* Fiber.join(saving);
      yield* Fiber.await(waiting);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.fresh(ServerBrowser.layer).pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, gate.fs)),
        ),
      ),
    );

    const restarted = yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      return yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "Late" },
      });
    }).pipe(Effect.provide(Layer.fresh(ServerBrowser.layer)));

    expect(restarted).toMatchObject({
      defaultProfileId: "profile-late",
      tabs: [{ profileId: "profile-late" }],
    });
  }).pipe(Effect.provide(dependencies)),
);

it.effect("profiles reported by one client survive another client's report", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      contextRequests.length = 0;
      const work = { id: "profile-work", name: "Work", kind: "persistent" } as const;
      const shared = { id: "profile-shared", name: "Shared", kind: "persistent" } as const;
      const openWork = () =>
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId: work.id },
        });
      const reportFromA = yield* browser.profileReporter;
      const clientB = yield* Scope.make();
      const reportFromB = yield* browser.profileReporter.pipe(
        Effect.provideService(Scope.Scope, clientB),
      );
      yield* reportFromA({ profiles: [work, shared], defaultProfileId: work.id });
      yield* reportFromB({ profiles: [shared], defaultProfileId: shared.id });
      expect(yield* openWork()).toMatchObject({
        defaultProfileId: shared.id,
        profiles: [
          { id: "default", name: "Default" },
          { id: "incognito", name: "Incognito", incognito: true },
          { id: work.id, name: work.name },
          { id: shared.id, name: shared.name },
        ],
      });
      expect(contextRequests).toEqual([{ profileId: work.id, isolated: false }]);
      yield* Scope.close(clientB, Exit.void);
      expect(yield* openWork()).toMatchObject({ defaultProfileId: work.id });
      yield* reportFromA({ profiles: [shared], defaultProfileId: shared.id });
      const removed = yield* openWork().pipe(Effect.flip);
      expect(removed).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason:
          'No browser profile is named "profile-work". Use one of: Default (id default), Incognito (id incognito), Shared (id profile-shared).',
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { budget: "agent", limit: 8 },
  { budget: "server", limit: 32 },
])("opens and popups reserve the $budget budget before session creation", ({ budget, limit }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = (target = scope) =>
        broker.invoke<PreviewAutomationStatus>({
          scope: target,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
      for (let index = 1; index < limit - 3; index++) {
        yield* open(budget === "agent" ? scope : asSession(`other-${Math.floor(index / 8)}`));
      }

      const sessionGate = Promise.withResolvers<void>();
      const launchGate = (contextGate = Promise.withResolvers<void>());
      const sessionStarted = Promise.withResolvers<void>();
      const realOpen = manager.open;
      const delayedOpen = vi.spyOn(manager, "open").mockImplementation((input) =>
        Effect.promise(() => {
          sessionStarted.resolve();
          return sessionGate.promise;
        }).pipe(Effect.andThen(realOpen(input))),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          sessionGate.resolve();
          launchGate.resolve();
          delayedOpen.mockRestore();
        }),
      );
      const events = yield* manager.subscribeEvents;
      const first = yield* open().pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => sessionStarted.promise);
      const popup = makeContext();
      const resized = Promise.withResolvers<void>();
      const setViewportSize = popup.page.setViewportSize;
      popup.page.setViewportSize = vi.fn(async (size) => {
        await setViewportSize(size);
        if (size?.width === 900) resized.resolve();
      });
      const newCDPSession = popup.newCDPSession;
      popup.newCDPSession = async (target) => {
        await launchGate.promise;
        return newCDPSession(target);
      };
      contexts[0]!.page.emit("popup", popup.page);
      const last = yield* open().pipe(Effect.result, Effect.forkScoped);
      const overflow = yield* open().pipe(Effect.result, Effect.forkScoped);
      // The host processes this after the opens, while manager creation is blocked.
      const reused = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "open",
        input: { show: false },
      });
      expect(reused.tabId).toBe(tabId);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(
        limit - 3,
      );

      sessionGate.resolve();
      for (let count = 0; count < 3; count++) {
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        yield* manager.resize({
          threadId: scope.thread.threadId,
          tabId: event.tabId,
          viewport: { _tag: "freeform", width: 900, height: 700 },
        });
      }
      // The same slots must stay reserved after publication, while pages are still opening.
      const duringLaunch = yield* open().pipe(Effect.result, Effect.forkScoped);
      const rejectedPopup = makeContext();
      contexts[0]!.page.emit("popup", rejectedPopup.page);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      launchGate.resolve();

      expect((yield* Fiber.join(first))._tag).toBe("Success");
      expect((yield* Fiber.join(last))._tag).toBe("Success");
      for (const fiber of [overflow, duringLaunch]) {
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "PreviewAutomationControlInterruptedError", reason: "tabLimit" },
        });
      }
      yield* Effect.promise(() => resized.promise);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      for (const session of sessions)
        yield* browser.attachViewer(viewerInput(session.tabId, false));
      expect(sessions).toHaveLength(limit);
      expect(popup.page.isClosed()).toBe(false);
      expect(rejectedPopup.page.isClosed()).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(limit);
    }),
  ).pipe(Effect.provide(placementLayer)),
);

it.effect("failed session and browser launches release capacity, as does closing a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 7; count++) yield* open;
      const failSession = vi
        .spyOn(manager, "open")
        .mockImplementationOnce(() => Effect.die(new Error("session creation failed")));
      yield* Effect.addFinalizer(() => Effect.sync(() => failSession.mockRestore()));
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      failSession.mockRestore();
      const events = yield* manager.subscribeEvents;
      contextFailure = new Error("Chromium launch failed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      let failedSession = yield* PubSub.take(events);
      while (failedSession.type !== "opened") failedSession = yield* PubSub.take(events);
      // A failed launch must not leave a session a viewer can relaunch past the budget.
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      contextFailure = null;
      pageSetupFailure = new Error("Target page, context or browser has been closed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      pageSetupFailure = null;
      // Setup that fails after the page exists must not leave the page or its context open.
      expect(contexts.at(-1)!.close).toHaveBeenCalled();
      expect(contexts.at(-1)!.page.isClosed()).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      expect((yield* open).available).toBe(true);
      expect(yield* open.pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(
        yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(failedSession.tabId),
            operation: "open",
            input: { show: false },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError" });
      const browser = yield* ServerBrowser.ServerBrowser;
      expect(
        yield* browser.attachViewer(viewerInput(failedSession.tabId, false)).pipe(Effect.flip),
      ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect((yield* open).available).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(8);
    }),
  ).pipe(Effect.provide(placementLayer)),
);

it.effect("a navigation that fails while a load reads its title keeps its failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const page = contexts[0]!.page;
      const heldTitle = Promise.withResolvers<string>();
      page.title.mockImplementationOnce(() => heldTitle.promise);
      yield* Effect.promise(() => page.goto("https://example.com/first"));
      const failing = {
        url: () => "https://example.com/missing",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }),
      };
      page.emit("request", failing);
      page.emit("requestfailed", failing);
      heldTitle.resolve("Held");
      // A load at the same await depth reports after the held one, so its Success marks the end.
      page.emit("load");

      const statuses: Array<string> = [];
      while (!statuses.at(-1)?.startsWith("Success")) {
        const event = yield* PubSub.take(events);
        if (event.type === "failed" && event.tabId === tabId) {
          statuses.push(`LoadFailed ${event.url}`);
        } else if (event.type === "navigated" && event.tabId === tabId) {
          const status = event.snapshot.navStatus;
          if (status._tag === "Success") statuses.push(`Success ${status.title}`);
          else if (status._tag === "Loading") statuses.push(`Loading ${status.url}`);
        }
      }
      expect(statuses).toEqual([
        "Loading https://example.com/missing",
        "LoadFailed https://example.com/missing",
        "Success test page",
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("agent admission freezes selection before opened publication and delayed placement", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const broker = yield* Broker.PreviewAutomationBroker;
    const manager = yield* Manager.PreviewManager;
    const selection = yield* Selection.RenderHostSelection;
    const placement = yield* Placement.RenderPlacement;
    const admitted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const realPlace = placement.place;
    const delayed = vi.spyOn(placement, "place").mockImplementation((snapshot) =>
      Effect.promise(() => {
        admitted.resolve();
        return resume.promise;
      }).pipe(Effect.andThen(realPlace(snapshot))),
    );
    const bindings: unknown[] = [];
    const boundSelections = new Map<string, unknown>();
    const realSelectionBind = selection.bind;
    const recordSelection = vi.spyOn(selection, "bind").mockImplementation((key, inherited) =>
      realSelectionBind(key, inherited).pipe(
        Effect.tap((bound) =>
          Effect.sync(() => {
            boundSelections.set(key.tabId, bound);
          }),
        ),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => recordSelection.mockRestore()));
    const realOpen = manager.open;
    const observed = vi.spyOn(manager, "open").mockImplementation((input) =>
      realOpen({
        ...input,
        beforePublish: (snapshot) => {
          input.beforePublish?.(snapshot);
          bindings.push(boundSelections.get(snapshot.tabId));
        },
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        resume.resolve();
        delayed.mockRestore();
        observed.mockRestore();
      }),
    );
    yield* Effect.yieldNow;
    const events = yield* manager.subscribeEvents;
    const opening = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      })
      .pipe(Effect.result, Effect.forkScoped);
    yield* Effect.promise(() => admitted.promise);
    let event = yield* PubSub.take(events);
    while (event.type !== "opened") event = yield* PubSub.take(events);
    const admittedBinding = yield* selection.binding(event.snapshot);
    yield* selection.setDefault({ _tag: "companion", hostId: "offline" });
    resume.resolve();
    const firstResult = yield* Fiber.join(opening);
    expect(bindings).toEqual([{ _tag: "server" }]);
    expect(admittedBinding).toEqual({ _tag: "server" });
    expect(firstResult).toMatchObject({ _tag: "Success" });
    expect(contextRequests).toHaveLength(1);
    expect(
      yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        })
        .pipe(Effect.flip),
    ).toMatchObject({ outcome: "not_started" });
    expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
    yield* broker.invoke({
      scope,
      tabId: PreviewTabId.make(event.tabId),
      operation: "close",
      input: {},
    });
    // The manager mirror releases bindings before processing the following opened event.
    yield* selection.setDefault({ _tag: "server" });
    yield* broker.invoke({
      scope,
      operation: "open",
      input: { reuseExistingTab: false, show: false },
    });
    expect(yield* selection.binding(event.snapshot)).toBeUndefined();
    expect((yield* selection.thread(scope.thread.threadId)).tabs).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live.each([true, false])(
  "server popup keeps its adopted page after default changes (opener binding %s)",
  (recorded) =>
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const selection = yield* Selection.RenderHostSelection;
      const placement = yield* Placement.RenderPlacement;
      const openerKey = { threadId: scope.thread.threadId, tabId };
      if (recorded) yield* selection.bind(openerKey);
      else yield* selection.release(openerKey);
      yield* selection.setDefault({ _tag: "companion", hostId: "other-browser" });
      const mounts = vi.spyOn(placement, "awaitCompanion");
      yield* Effect.addFinalizer(() => Effect.sync(() => mounts.mockRestore()));
      const popup = makeContext();
      const openerContext = contexts[0]!;
      popup.page.context = () => openerContext;
      const cdpTargets: unknown[] = [];
      const realCDP = openerContext.newCDPSession;
      openerContext.newCDPSession = async (target) => {
        cdpTargets.push(target);
        return realCDP(target);
      };
      const events = yield* manager.subscribeEvents;
      contexts[0]!.page.emit("popup", popup.page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened" || event.tabId === tabId) event = yield* PubSub.take(events);
      expect(yield* selection.binding(event.snapshot)).toEqual({ _tag: "server" });
      yield* browser.attachViewer(viewerInput(event.tabId, false));
      expect(popup.page.context()).toBe(openerContext);
      expect(cdpTargets).toContain(popup.page);
      expect(popup.sessions).toEqual([]);
      expect(popup.page.isClosed()).toBe(false);
      expect(mounts).not.toHaveBeenCalled();
      expect(desktopConnections).toEqual([]);
      expect(contextRequests).toHaveLength(1);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId: event.tabId, openerTabId: tabId }),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live("popup adoption rejects a conflicting prebind before publication and releases it", () =>
  Effect.gen(function* () {
    const { tabId } = yield* ready;
    const manager = yield* Manager.PreviewManager;
    const selection = yield* Selection.RenderHostSelection;
    yield* selection.setDefault({ _tag: "companion", hostId: "conflicting" });
    const placement = yield* Placement.RenderPlacement;
    let popupKey: { threadId: string; tabId: string } | undefined;
    const realOpen = manager.open;
    const conflict = vi.spyOn(manager, "open").mockImplementation((input) =>
      realOpen({
        ...input,
        beforePublish: (snapshot) => {
          popupKey = snapshot;
          placement.bindAtOpen(snapshot);
          input.beforePublish?.(snapshot);
        },
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => conflict.mockRestore()));
    const popup = makeContext();
    const closed = Promise.withResolvers<void>();
    popup.page.on("close", () => closed.resolve());
    contexts[0]!.page.emit("popup", popup.page);
    yield* Effect.promise(() => closed.promise);
    expect(popupKey).toBeDefined();
    expect(yield* selection.binding(popupKey!)).toBeUndefined();
    expect(
      (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
    ).toEqual([tabId]);
    expect(desktopConnections).toEqual([]);
    expect(popup.sessions).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live("companion popup is explicitly refused without a second mount or mixed CDP adoption", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const selection = yield* Selection.RenderHostSelection;
    const registry = yield* CompanionRegistry.CompanionHostRegistry;
    const placement = yield* Placement.RenderPlacement;
    const manager = yield* Manager.PreviewManager;
    const online = vi.spyOn(registry, "status").mockImplementation((hostId) =>
      Effect.succeed({
        hostId,
        label: "Mini",
        platform: "synthetic",
        online: true,
        lastSeenAt: 0,
        runtimeIdentity: desktopRuntimeIdentity,
        connectionGeneration: 1,
        capabilities: {
          cdp: true,
          clipboardText: true,
          uploads: false,
          downloads: false,
          recording: false,
        },
      }),
    );
    const mount = vi
      .spyOn(placement, "awaitCompanion")
      .mockImplementationOnce(() => Effect.void)
      .mockImplementation(() =>
        Effect.fail(
          new CompanionRegistry.CompanionHostUnavailable({
            hostId: "mini",
            label: "Mini",
            state: "timeout",
          }),
        ),
      );
    const endpoint = vi
      .spyOn(placement.channel, "endpoint")
      .mockImplementation((key) => Effect.succeed(`ws://companion/${key.tabId}`));
    const evidence = vi
      .spyOn(placement.channel, "runtimeEvidence")
      .mockReturnValue(
        Effect.succeed({ runtimeIdentity: desktopRuntimeIdentity, attachmentGeneration: 1 }),
      );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        online.mockRestore();
        mount.mockRestore();
        endpoint.mockRestore();
        evidence.mockRestore();
      }),
    );
    yield* selection.setDefault({ _tag: "companion", hostId: "mini" });
    const { tabId } = yield* ready;
    expect(desktopConnections).toHaveLength(1);
    expect(mount).toHaveBeenCalledTimes(1);
    const popup = makeContext();
    const closed = Promise.withResolvers<void>();
    popup.page.on("close", () => closed.resolve());
    const order: unknown[] = [];
    const inheritedSelections: unknown[] = [];
    const realSelectionBind = selection.bind;
    const recordSelection = vi.spyOn(selection, "bind").mockImplementation((key, inherited) => {
      inheritedSelections.push(inherited);
      return realSelectionBind(key, inherited);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => recordSelection.mockRestore()));
    const realBind = placement.bindAtOpen;
    const bind = vi.spyOn(placement, "bindAtOpen").mockImplementation((key, opener) => {
      order.push({ opener });
      return realBind(key, opener);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => bind.mockRestore()));
    desktopConnections[0]!.context.page.emit("popup", popup.page);
    yield* Effect.promise(() => closed.promise);
    expect(order).toEqual([{ opener: { threadId: scope.thread.threadId, tabId } }]);
    expect(inheritedSelections[0]).toEqual({ _tag: "companion", hostId: "mini" });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(desktopConnections).toHaveLength(1);
    expect(contextRequests).toEqual([]);
    expect(popup.sessions).toEqual([]);
    expect(
      (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
    ).toEqual([tabId]);
    expect((yield* selection.thread(scope.thread.threadId)).tabs.map((s) => s.tabId)).toEqual([
      tabId,
    ]);
  }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live("failed client placement releases its binding and cannot retry on a changed default", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const manager = yield* Manager.PreviewManager;
    const selection = yield* Selection.RenderHostSelection;
    const placement = yield* Placement.RenderPlacement;
    yield* selection.setDefault({ _tag: "companion", hostId: "offline-client-host" });
    const events = yield* manager.subscribeEvents;
    const opened = yield* manager.open({
      threadId: scope.thread.threadId,
      runtime: "server",
      beforePublish: (snapshot) => {
        placement.bindAtOpen(snapshot);
      },
    });
    let event = yield* PubSub.take(events);
    while (event.type !== "closed" || event.tabId !== opened.tabId)
      event = yield* PubSub.take(events);
    expect(yield* selection.binding(opened)).toBeUndefined();
    yield* selection.setDefault({ _tag: "server" });
    const browser = yield* ServerBrowser.ServerBrowser;
    expect(
      yield* browser.attachViewer(viewerInput(opened.tabId, false)).pipe(Effect.flip),
    ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
    expect(contextRequests).toEqual([]);
    expect(desktopConnections).toEqual([]);
    expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

// Keep placement/channel seams synthetic while exercising the real manager mirror and tab lifecycle.
const companionFixture = Effect.gen(function* () {
  const registry = yield* CompanionRegistry.CompanionHostRegistry;
  const placement = yield* Placement.RenderPlacement;
  let online = true;
  const status = vi.spyOn(registry, "status").mockImplementation((hostId) =>
    Effect.sync(() => ({
      hostId,
      label: "Mini",
      platform: "synthetic",
      online,
      lastSeenAt: 0,
      runtimeIdentity: desktopRuntimeIdentity,
      connectionGeneration: 1,
      capabilities: {
        cdp: true,
        clipboardText: true,
        uploads: false,
        downloads: false,
        recording: false,
      },
    })),
  );
  const mount = vi.spyOn(placement, "awaitCompanion").mockReturnValue(Effect.void);
  const endpoint = vi
    .spyOn(placement.channel, "endpoint")
    .mockImplementation((key) => Effect.succeed(`ws://companion/${key.tabId}`));
  const evidence = vi
    .spyOn(placement.channel, "runtimeEvidence")
    .mockReturnValue(
      Effect.succeed({ runtimeIdentity: desktopRuntimeIdentity, attachmentGeneration: 1 }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      status.mockRestore();
      mount.mockRestore();
      endpoint.mockRestore();
      evidence.mockRestore();
    }),
  );
  return {
    mount,
    setOnline: (value: boolean) => {
      online = value;
    },
  };
});

it.live.each(["client", "human popup"] as const)(
  "failed initial %s admission stays inert behind a held production mirror",
  (kind) =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const selection = yield* Selection.RenderHostSelection;
      const placement = yield* Placement.RenderPlacement;
      const companion = yield* companionFixture;
      const openClient = () =>
        manager.open({
          threadId: scope.thread.threadId,
          runtime: "server",
          beforePublish: (snapshot) => {
            placement.bindAtOpen(snapshot);
          },
        });
      let opener: Awaited<Effect.Success<ReturnType<typeof openClient>>> | undefined;
      if (kind === "human popup") {
        yield* selection.setDefault({ _tag: "companion", hostId: "mini" });
        opener = yield* openClient();
        yield* browser.attachViewer(viewerInput(opener.tabId, false));
      }
      yield* selection.setDefault({ _tag: "server" });
      const held = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      let first = true;
      let markerId: string | undefined;
      const realPlace = placement.place;
      const places = vi.spyOn(placement, "place").mockImplementation((snapshot) => {
        if (first) {
          first = false;
          return Effect.promise(() => {
            held.resolve();
            return resume.promise;
          }).pipe(Effect.andThen(realPlace(snapshot)));
        }
        if (snapshot.tabId === markerId) drained.resolve();
        return realPlace(snapshot);
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resume.resolve();
          places.mockRestore();
        }),
      );
      const releases = vi.spyOn(placement, "release");
      const closes = vi.spyOn(manager, "close");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releases.mockRestore();
          closes.mockRestore();
        }),
      );
      yield* openClient();
      yield* Effect.promise(() => held.promise);
      yield* selection.setDefault({ _tag: "companion", hostId: "mini" });
      const events = yield* manager.subscribeEvents;
      let failedId: string;
      if (kind === "client") {
        companion.setOnline(false);
        const failed = yield* openClient();
        failedId = failed.tabId;
        const errors = yield* Effect.all(
          [
            browser.attachViewer(viewerInput(failedId, false)).pipe(Effect.flip),
            browser.attachViewer(viewerInput(failedId, false)).pipe(Effect.flip),
          ],
          { concurrency: "unbounded" },
        );
        expect(errors).toEqual([
          expect.objectContaining({ _tag: "ServerBrowserLaunchError" }),
          expect.objectContaining({ _tag: "ServerBrowserLaunchError" }),
        ]);
      } else {
        const popup = makeContext();
        const closed = Promise.withResolvers<void>();
        popup.page.on("close", () => closed.resolve());
        desktopConnections[0]!.context.page.emit("popup", popup.page);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        failedId = event.tabId;
        yield* Effect.promise(() => closed.promise);
        expect(popup.sessions).toEqual([]);
      }
      let event = yield* PubSub.take(events);
      while (event.type !== "closed" || event.tabId !== failedId)
        event = yield* PubSub.take(events);
      expect(
        yield* selection.binding({ threadId: scope.thread.threadId, tabId: failedId }),
      ).toBeUndefined();
      yield* selection.setDefault({ _tag: "server" });
      const marker = yield* openClient();
      markerId = marker.tabId;
      resume.resolve();
      yield* Effect.promise(() => drained.promise);
      yield* browser.attachViewer(viewerInput(markerId, false));
      expect(places.mock.calls.filter(([s]) => s.tabId === failedId)).toHaveLength(1);
      expect(contextRequests).toHaveLength(2);
      expect(desktopConnections).toHaveLength(opener ? 1 : 0);
      expect(companion.mount).toHaveBeenCalledTimes(opener ? 1 : 0);
      expect(closes.mock.calls.filter(([s]) => s.tabId === failedId)).toHaveLength(1);
      expect(releases.mock.calls.filter(([s]) => s.tabId === failedId)).toHaveLength(1);
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.some(
          (s) => s.tabId === failedId,
        ),
      ).toBe(false);
      expect(
        (yield* selection.thread(scope.thread.threadId)).tabs.some((s) => s.tabId === failedId),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

const companionTransport = Effect.gen(function* () {
  const registry = yield* CompanionRegistry.CompanionHostRegistry;
  const input = yield* Queue.unbounded<ReadonlyArray<string>>();
  const output = yield* Queue.unbounded<CompanionDown>();
  const connection = yield* registry
    .connect({
      read: Queue.take(input).pipe(
        Effect.mapError((cause) => new CompanionRegistry.CompanionTransportError({ cause })),
      ),
      write: (text) => Queue.offer(output, JSON.parse(text) as CompanionDown).pipe(Effect.asVoid),
      close: () => Effect.void,
      writableLength: () => 0,
    })
    .pipe(Effect.scoped, Effect.forkScoped);
  const send = (message: CompanionUp) => Queue.offer(input, [JSON.stringify(message)]);
  yield* send({
    type: "hello",
    protocol: 1,
    hostId: "mini",
    label: "Mini",
    platform: "synthetic",
    runtimeIdentity: desktopRuntimeIdentity,
    capabilities: {
      cdp: true,
      clipboardText: true,
      uploads: false,
      downloads: false,
      recording: false,
    },
  });
  expect((yield* Queue.take(output)).type).toBe("welcome");
  const assignments = yield* Queue.take(output);
  if (assignments.type !== "assignments") throw new Error("Expected reconnect assignments");
  const attach = (key: { threadId: string; tabId: string }) =>
    send({
      type: "browser",
      event: {
        ...key,
        type: "attached",
        runtimeIdentity: desktopRuntimeIdentity,
      },
    });
  yield* Effect.forEach(assignments.tabs, attach);
  yield* Stream.fromQueue(output).pipe(
    Stream.runForEach((message) =>
      message.type === "mount" ? attach(message).pipe(Effect.asVoid) : Effect.void,
    ),
    Effect.forkScoped,
  );
  return { disconnect: Fiber.interrupt(connection), assignments: assignments.tabs };
});

it.live(
  "established companion tab survives an offline viewer retry and reconnects on its pinned host",
  () =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const registry = yield* CompanionRegistry.CompanionHostRegistry;
      const selection = yield* Selection.RenderHostSelection;
      const placement = yield* Placement.RenderPlacement;
      const endpoint = vi
        .spyOn(placement.channel, "endpoint")
        .mockImplementation((key) => Effect.succeed(`ws://companion/${key.tabId}`));
      yield* Effect.addFinalizer(() => Effect.sync(() => endpoint.mockRestore()));
      const companion = yield* companionTransport;
      yield* selection.setDefault({ _tag: "companion", hostId: "mini" });
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        beforePublish: (snapshot) => {
          placement.bindAtOpen(snapshot);
        },
      });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      const release = vi.spyOn(placement, "release");
      const unassign = vi.spyOn(registry, "unassign");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          release.mockRestore();
          unassign.mockRestore();
        }),
      );
      yield* companion.disconnect;
      let output = yield* Queue.take(viewer.output);
      while (output._tag !== "reconnect") output = yield* Queue.take(viewer.output);
      yield* selection.setDefault({ _tag: "server" });
      const retries = yield* Effect.all(
        [
          browser.attachViewer(viewerInput(opened.tabId, false)).pipe(Effect.flip),
          browser.attachViewer(viewerInput(opened.tabId, false)).pipe(Effect.flip),
        ],
        { concurrency: "unbounded" },
      );
      for (const error of retries)
        expect(error).toMatchObject({
          _tag: "ServerBrowserLaunchError",
          cause: { _tag: "CompanionHostUnavailable", state: "offline", outcome: "not_started" },
        });
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
      ).toEqual([opened.tabId]);
      expect(yield* selection.binding(opened)).toEqual({ _tag: "companion", hostId: "mini" });
      expect((yield* selection.thread(scope.thread.threadId)).tabs.map((s) => s.tabId)).toEqual([
        opened.tabId,
      ]);
      expect(release).not.toHaveBeenCalled();
      expect(unassign).not.toHaveBeenCalled();
      const returned = yield* companionTransport;
      expect(returned.assignments).toEqual([{ threadId: opened.threadId, tabId: opened.tabId }]);
      yield* browser.attachViewer(viewerInput(opened.tabId, false));
      expect(desktopConnections.map((c) => c.endpoint)).toEqual([
        `ws://companion/${opened.tabId}`,
        `ws://companion/${opened.tabId}`,
      ]);
      expect(contextRequests).toEqual([]);
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
      ).toEqual([opened.tabId]);
    }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live.each([true, false])(
  "closing a pending reconnect releases once after settlement (host online %s)",
  (online) =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const selection = yield* Selection.RenderHostSelection;
      const placement = yield* Placement.RenderPlacement;
      const companion = yield* companionFixture;
      yield* selection.setDefault({ _tag: "companion", hostId: "mini" });
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        beforePublish: (snapshot) => {
          placement.bindAtOpen(snapshot);
        },
      });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      yield* Effect.promise(() => desktopDetachSubscribed.promise);
      desktopDetaches.emit("detach", opened);
      let output = yield* Queue.take(viewer.output);
      while (output._tag !== "reconnect") output = yield* Queue.take(viewer.output);
      companion.setOnline(online);
      const held = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      const realPlace = placement.place;
      const places = vi.spyOn(placement, "place").mockImplementation((snapshot) =>
        snapshot.tabId === opened.tabId
          ? Effect.promise(() => {
              held.resolve();
              return resume.promise;
            }).pipe(Effect.andThen(realPlace(snapshot)))
          : realPlace(snapshot).pipe(Effect.tap(() => Effect.sync(() => drained.resolve()))),
      );
      const releases = vi.spyOn(placement, "release");
      const closes = vi.spyOn(manager, "close");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resume.resolve();
          places.mockRestore();
          releases.mockRestore();
          closes.mockRestore();
        }),
      );
      const retry = yield* browser
        .attachViewer(viewerInput(opened.tabId, false))
        .pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => held.promise);
      yield* manager.close({
        threadId: scope.thread.threadId,
        tabId: PreviewTabId.make(opened.tabId),
      });
      yield* selection.setDefault({ _tag: "server" });
      const replacement = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        beforePublish: (snapshot) => {
          placement.bindAtOpen(snapshot);
        },
      });
      yield* Effect.promise(() => drained.promise);
      expect(releases.mock.calls.filter(([s]) => s.tabId === opened.tabId)).toHaveLength(0);
      resume.resolve();
      expect(yield* Fiber.join(retry)).toMatchObject({ _tag: "Failure" });
      yield* browser.attachViewer(viewerInput(replacement.tabId, false));
      expect(releases.mock.calls.filter(([s]) => s.tabId === opened.tabId)).toHaveLength(1);
      expect(closes.mock.calls.filter(([s]) => s.tabId === opened.tabId)).toHaveLength(1);
      expect(yield* selection.binding(opened)).toBeUndefined();
      expect(yield* selection.binding(replacement)).toEqual({ _tag: "server" });
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
      ).toEqual([replacement.tabId]);
      expect((yield* selection.thread(scope.thread.threadId)).tabs.map((s) => s.tabId)).toEqual([
        replacement.tabId,
      ]);
      expect(contextRequests).toHaveLength(1);
      if (online) expect(desktopConnections[1]!.context.page.goto).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(placementLayer)),
);

it.live(
  "REC-R registered logical retirement releases a desktop pin without claiming page cessation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        desktopRendersNext = true;
        const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
        yield* browser.attachViewer(viewerInput(opened.tabId, true));
        const tabId = PreviewTabId.make(opened.tabId);
        const status = yield* broker.invoke({ scope, operation: "status", tabId, input: {} });
        expect(status).toMatchObject({
          selectedClient: { runtimeIdentity: desktopRuntimeIdentity },
        });
        const page = desktopConnections[0]!.context.page;
        // The desktop relay cannot install its unload listener; logical removal still completes.
        page.exposeFunction.mockRejectedValueOnce(new Error("Desktop page unavailable"));
        yield* manager.close({ threadId: scope.thread.threadId, tabId });
        yield* Effect.promise(() => desktopReleased.promise);
        const missing = yield* broker
          .invoke({ scope, operation: "snapshot", tabId, input: {} })
          .pipe(Effect.flip, Effect.orDie);
        expect(missing).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError", tabId });
        expect(page.close).not.toHaveBeenCalled();
      }),
    ).pipe(Effect.provide(layer)),
);

const recordingStatus = (broker: Broker.PreviewAutomationBroker["Service"], tabId: string) =>
  broker.invoke<PreviewAutomationStatus>({
    scope,
    tabId: PreviewTabId.make(tabId),
    operation: "status",
    input: {},
  });
const recordingStart = (
  broker: Broker.PreviewAutomationBroker["Service"],
  tabId: string,
  timeoutMs = 1000,
) =>
  broker.invoke({
    scope,
    tabId: PreviewTabId.make(tabId),
    operation: "recordingStart",
    input: {},
    timeoutMs,
  });

it.live(
  "status owns its title deadline through the real broker and publishes recorder metadata",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost/test" },
        });

        const entered = Promise.withResolvers<void>();
        contexts[0]!.page.title.mockImplementation(() => {
          entered.resolve();
          return new Promise<never>(() => {});
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const pending = yield* broker
            .invoke<PreviewAutomationStatus>({
              scope,
              tabId,
              operation: "status",
              input: {},
              timeoutMs: 100,
            })
            .pipe(Effect.forkScoped);
          yield* Effect.promise(() => entered.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));

          expect(yield* Fiber.join(pending)).toMatchObject({
            title: null,
            recording: { state: "idle" },
          });
        } finally {
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(["scratch", "script"] as const)(
  "abandons %s preparation promptly; old completion cannot touch successor B",
  (held) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        if (held === "scratch") {
          scratchGate = gate;
          scratchEntered = entered;
        } else
          encoderGate = async (script) => {
            if (typeof script === "string") {
              entered.resolve();
              await gate.promise;
            }
          };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const a = yield* recordingStart(broker, tabId, 100).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          yield* Effect.promise(() => entered.promise);
          const tabSession = contexts[0]!.sessions[0]!;
          tabSession.send.mockClear();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
          expect(yield* Fiber.join(a)).toMatchObject({
            _tag: "Failure",
            failure: { outcome: "not_started" },
          });
          scratchGate = null;
          encoderGate = null;
          const b = yield* recordingStart(broker, tabId);
          const calls = tabSession.send.mock.calls.length;
          gate.resolve();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(tabSession.send.mock.calls.length).toBe(calls);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "active", startedAt: (b as { startedAt: string }).startedAt },
          });
          const old = held === "scratch" ? encoders[1]! : encoders[0]!;
          expect(old.close).toHaveBeenCalled();
          const count = encoders.length;
          yield* recordingStart(broker, tabId, 10);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20));
          expect(encoders).toHaveLength(count);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "active" },
          });
        } finally {
          gate.resolve();
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(["capture", "session", "start"] as const)(
  "submitted %s keeps serialization until answered and never starts after abandonment",
  (held) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        let recorder: ReturnType<typeof makeSession> | undefined;
        const base = contexts[0]!.sessions[0]!;
        if (held === "capture") {
          const original = base.send.getMockImplementation()!;
          base.send.mockImplementation(async (method, input) => {
            if (method === "Page.captureScreenshot") {
              entered.resolve();
              await gate.promise;
            }
            return original(method, input);
          });
        }
        sessionHook = async (session, index) => {
          if (index !== 2) return;
          recorder = session;
          if (held === "session") {
            entered.resolve();
            await gate.promise;
          }
          if (held === "start") {
            const original = session.send.getMockImplementation()!;
            session.send.mockImplementation(async (method, input) => {
              if (method === "Page.startScreencast") {
                entered.resolve();
                await gate.promise;
              }
              return original(method, input);
            });
          }
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const a = yield* recordingStart(broker, tabId, 100).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          yield* Effect.promise(() => entered.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
          expect(a.pollUnsafe() === undefined).toBe(true);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "abandoning" },
          });
          expect(encoders[0]!.close).toHaveBeenCalled();
          const refusal = yield* broker
            .invoke({ scope, tabId, operation: "snapshot", input: {} })
            .pipe(Effect.result);
          expect(refusal).toMatchObject({ _tag: "Failure", failure: { outcome: "not_started" } });
          gate.resolve();
          expect(yield* Fiber.join(a)).toMatchObject({ _tag: "Failure" });
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "idle" },
          });
          if (held === "session")
            expect(recorder!.send).not.toHaveBeenCalledWith(
              "Page.startScreencast",
              expect.anything(),
            );
          if (held === "start")
            expect(
              recorder!.send.mock.calls.filter(([method]) => method === "Page.stopScreencast"),
            ).toHaveLength(1);
          sessionHook = null;
          yield* recordingStart(broker, tabId);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "active" },
          });
        } finally {
          gate.resolve();
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(["confirmed", "protocol-error", "transport-closed"] as const)(
  "failed native start cleanup requires proof and all answers (%s)",
  (cleanup) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        sessionHook = async (session, index) => {
          if (index !== 2) return;
          const original = session.send.getMockImplementation()!;
          session.send.mockImplementation(async (method, input) => {
            if (method === "Page.startScreencast") throw new Error("start protocol error");
            if (method === "Page.stopScreencast" && cleanup !== "confirmed") {
              if (cleanup === "transport-closed") session.emit("close");
              throw new Error("stop error");
            }
            return original(method, input);
          });
        };
        const start = yield* recordingStart(broker, tabId).pipe(Effect.result, Effect.forkScoped);
        // A status yields to the host without relying on elapsed time.
        yield* recordingStatus(broker, tabId);
        if (cleanup === "transport-closed") {
          yield* Effect.yieldNow;
          expect(start.pollUnsafe() === undefined).toBe(true);
        } else {
          const result = yield* Fiber.join(start);
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { outcome: cleanup === "confirmed" ? "reported" : "unknown" },
          });
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: cleanup === "confirmed" ? "idle" : "unknown" },
          });
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(["error", "ontime", "late-success", "late-error", "closed"] as const)(
  "real recording_stop handler preserves pending bytes without inventing success (%s)",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const config = yield* ServerConfig.ServerConfig;
        yield* recordingStart(broker, tabId);
        const session = contexts[0]!.sessions.at(-1)!;
        const stop = Promise.withResolvers<Record<string, unknown>>();
        const submitted = Promise.withResolvers<void>();
        const original = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          if (method === "Page.stopScreencast") {
            submitted.resolve();
            return stop.promise;
          }
          return original(method, input);
        });
        const deps = Layer.mergeAll(
          McpToolAccessTestkit.liveThreadsLayer,
          Layer.succeed(Broker.PreviewAutomationBroker, broker),
          Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        );
        const toolkit = yield* PreviewStandardToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(deps)),
          ),
        );
        const written = Promise.withResolvers<string>();
        const write = (yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        )).writeFile;
        const spy = vi.spyOn(NodeFSP, "writeFile").mockImplementation(async (...args) => {
          await write(...args);
          if (String(args[0]).includes("pending-")) written.resolve(String(args[0]));
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const call = yield* toolkit
            .handle("preview_recording_stop", { tabId })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provide(deps),
              Effect.result,
              Effect.forkScoped,
            );
          yield* Effect.promise(() => submitted.promise);
          const pendingPath = yield* Effect.promise(() => written.promise);
          expect(yield* Effect.promise(() => NodeFSP.readFile(pendingPath, "utf8"))).toBe("frame");
          expect(call.pollUnsafe() === undefined).toBe(true);
          expect(yield* broker.readRecordingOperation({ scope, input: { tabId } })).toMatchObject({
            result: { status: "pending" },
          });
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "stopping", startedAt: expect.any(String) },
          });
          const conflicting = yield* broker
            .invoke({ scope, tabId, operation: "recordingStop", input: {} })
            .pipe(Effect.result);
          expect(conflicting).toMatchObject({
            _tag: "Failure",
            failure: { outcome: "not_started" },
          });
          expect(JSON.stringify(conflicting)).not.toContain("RecordingNotActive");
          expect(call.pollUnsafe()).toBeUndefined();
          expect(yield* broker.readRecordingOperation({ scope, input: { tabId } })).toMatchObject({
            result: { status: "pending" },
          });
          if (mode.startsWith("late")) {
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(121_000));
            const result = yield* Fiber.join(call);
            expect(JSON.stringify(result)).not.toContain(pendingPath);
            expect(yield* broker.readRecordingOperation({ scope, input: { tabId } })).toMatchObject(
              { result: { status: "unknown" } },
            );
            expect(
              yield* broker
                .invoke({ scope, tabId, operation: "click", input: {} })
                .pipe(Effect.flip, Effect.orDie),
            ).toMatchObject({ outcome: "not_started", unreconciled: true });
          }
          if (mode === "closed") session.emit("close");
          if (mode === "error" || mode === "late-error" || mode === "closed")
            stop.reject(new Error("native stop failed"));
          else stop.resolve({});
          // Status is an independent observation; flushing native callbacks does not wait for a held command.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          if (mode === "closed") {
            expect(call.pollUnsafe() === undefined).toBe(true);
            expect(yield* recordingStatus(broker, tabId)).toMatchObject({
              recording: { state: "stopping" },
            });
          } else if (mode === "ontime") {
            const result = yield* Fiber.join(call);
            expect(result._tag).toBe("Success");
            expect(
              yield* Effect.promise(() =>
                NodeFSP.access(pendingPath).then(
                  () => true,
                  () => false,
                ),
              ),
            ).toBe(false);
            expect(yield* recordingStatus(broker, tabId)).toMatchObject({
              recording: { state: "idle" },
            });
          } else {
            if (mode === "error") {
              const result = yield* Fiber.join(call);
              expect(JSON.stringify(result)).not.toContain(pendingPath);
            }
            expect(yield* Effect.promise(() => NodeFSP.readFile(pendingPath, "utf8"))).toBe(
              "frame",
            );
            expect(yield* Effect.promise(() => NodeFSP.readdir(config.attachmentsDir))).toEqual([
              pendingPath.split("/").at(-1),
            ]);
            if (mode === "late-success") {
              expect(
                yield* broker.readRecordingOperation({ scope, input: { tabId } }),
              ).toMatchObject({
                result: {
                  status: "settled",
                  reportedOutcome: "success",
                  metadata: { status: "not_projected" },
                },
              });
              yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
            } else {
              expect(
                yield* broker.readRecordingOperation({ scope, input: { tabId } }),
              ).toMatchObject({ result: { status: "unknown" } });
              expect(yield* recordingStatus(broker, tabId)).toMatchObject({
                recording: { state: "unknown" },
              });
              expect(
                yield* broker
                  .invoke({ scope: asSession("observer"), tabId, operation: "snapshot", input: {} })
                  .pipe(Effect.flip, Effect.orDie),
              ).toMatchObject({ outcome: "not_started" });
            }
          }
          expect(
            session.send.mock.calls.filter(([method]) => method === "Page.stopScreencast"),
          ).toHaveLength(1);
        } finally {
          stop.resolve({});
          spy.mockRestore();
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(
  (["effect-on-release", "reply-on-release", "owner-error-answer"] as const).flatMap((mode) =>
    (["resolve", "reject", "never"] as const).map((cleanupMode) => ({ mode, cleanupMode })),
  ),
)(
  "shared debugger drains old stop/ack answers before B ($mode/$cleanupMode), with inert late callbacks and nongating cleanup",
  ({ mode, cleanupMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const native = { active: false };
        const sessions: ReturnType<typeof makeSession>[] = [];
        const callbackStop = Promise.withResolvers<void>();
        const ack = Promise.withResolvers<void>();
        const callbackSubmitted = Promise.withResolvers<void>();
        const ackSubmitted = Promise.withResolvers<void>();
        const detachGate = Promise.withResolvers<void>();
        const closeGate = Promise.withResolvers<void>();
        const stopSubmitted = Promise.withResolvers<void>();
        let stopCount = 0;
        let ownerAttached = true;
        let ownerErrors = 0;
        const answers: string[] = [];
        sessionHook = async (session, index) => {
          if (index < 2) return;
          sessions.push(session);
          let detached = false;
          session.detach.mockImplementation(async () => {
            await detachGate.promise;
            detached = true;
          });
          session.send.mockImplementation(async (method) => {
            if (detached) throw new Error("detached virtual owner");
            const effect = () => {
              if (method === "Page.startScreencast") native.active = true;
              if (method === "Page.stopScreencast") native.active = false;
            };
            if (mode === "reply-on-release") effect();
            if (index === 2 && method === "Page.stopScreencast" && ++stopCount === 1) {
              callbackSubmitted.resolve();
              await callbackStop.promise;
              if (mode === "owner-error-answer" && !ownerAttached) {
                ownerErrors++;
                answers.push("owner-error");
                throw new Error("relay protocol error: detached owner");
              }
            } else if (index === 2 && method === "Page.stopScreencast") stopSubmitted.resolve();
            if (index === 2 && method === "Page.screencastFrameAck") {
              ackSubmitted.resolve();
              // This legitimate ack is already forwarded; only its reply is held.
              await ack.promise;
              answers.push("ack-result");
            }
            if (mode !== "reply-on-release") effect();
            return {};
          });
        };
        yield* recordingStart(broker, tabId);
        const a = sessions[0]!;
        const encoder = encoders[0]!;
        const originalEvaluate = encoder.evaluate.getMockImplementation()!;
        let rejected = false;
        encoder.evaluate.mockImplementation(async (script, arg) => {
          if (
            typeof script === "function" &&
            script.toString().includes("__t3Recorder.frame") &&
            !rejected
          ) {
            rejected = true;
            return false;
          }
          return originalEvaluate(script, arg);
        });
        encoder.close.mockImplementation(() => closeGate.promise);
        const frame = { data: "ZnJhbWU=", metadata: { deviceWidth: 1280 }, sessionId: 1 };
        a.emit("Page.screencastFrame", frame);
        yield* Effect.promise(() => callbackSubmitted.promise);
        yield* Effect.promise(() => ackSubmitted.promise);
        const artifactWritten = Promise.withResolvers<void>();
        const write = (yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        )).writeFile;
        const writeSpy = vi.spyOn(NodeFSP, "writeFile").mockImplementation(async (...args) => {
          await write(...args);
          artifactWritten.resolve();
        });
        try {
          const stopping = yield* broker
            .invoke({ scope, tabId, operation: "recordingStop", input: {} })
            .pipe(Effect.forkScoped);
          yield* Effect.promise(() => stopSubmitted.promise);
          yield* Effect.promise(() => artifactWritten.promise);
          yield* recordingStatus(broker, tabId);
          const b = yield* recordingStart(broker, tabId).pipe(Effect.forkScoped);
          expect(stopping.pollUnsafe()).toBeUndefined();
          expect(b.pollUnsafe()).toBeUndefined();
          if (mode === "owner-error-answer") ownerAttached = false;
          callbackStop.resolve();
          yield* Effect.promise(() => Promise.resolve());
          yield* recordingStatus(broker, tabId);
          expect(stopping.pollUnsafe()).toBeUndefined();
          expect(b.pollUnsafe()).toBeUndefined();
          if (mode === "owner-error-answer") {
            expect(ownerErrors).toBe(1);
            expect(answers).toEqual(["owner-error"]);
            expect(a.detach).not.toHaveBeenCalled();
            expect(contexts[0]!.page.context().browser()!.isConnected()).toBe(true);
            expect(contexts[0]!.page.isClosed()).toBe(false);
          }
          ack.resolve();
          yield* Fiber.join(stopping);
          yield* Fiber.join(b);
          if (mode === "owner-error-answer") expect(answers).toEqual(["owner-error", "ack-result"]);
          expect(native.active).toBe(true);
          expect(a.detach).toHaveBeenCalledOnce();
          expect(encoder.close).toHaveBeenCalled();
          const sends = a.send.mock.calls.length;
          const writes = encoder.evaluate.mock.calls.length;
          for (const session of sessions) session.emit("Page.screencastFrame", frame);
          yield* recordingStatus(broker, tabId);
          expect(a.send.mock.calls.length).toBe(sends);
          expect(encoder.evaluate.mock.calls.length).toBe(writes);
          if (cleanupMode === "resolve") {
            closeGate.resolve();
            yield* recordingStatus(broker, tabId);
            detachGate.resolve();
          }
          if (cleanupMode === "reject") {
            detachGate.reject(new Error("old detach failed"));
            yield* recordingStatus(broker, tabId);
            closeGate.reject(new Error("old close failed"));
          }
          yield* recordingStatus(broker, tabId);
          expect(native.active).toBe(true);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "active" },
          });
        } finally {
          writeSpy.mockRestore();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(["confirm", "error", "closed"] as const)(
  "desktop replacement (%s) keeps a pending recorder barrier, including viewer stills, without physical-close proof",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        desktopRendersNext = true;
        const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
        const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
        const tabId = PreviewTabId.make(opened.tabId);
        yield* recordingStart(broker, tabId);
        const old = desktopConnections[0]!.context;
        const stop = Promise.withResolvers<Record<string, unknown>>();
        const submitted = Promise.withResolvers<void>();
        const session = old.sessions.at(-1)!;
        session.send.mockImplementation(async (method) => {
          if (method === "Page.stopScreencast") {
            submitted.resolve();
            return stop.promise;
          }
          return {};
        });
        const stopping = yield* broker
          .invoke({ scope, tabId, operation: "recordingStop", input: {} })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Effect.promise(() => submitted.promise);
        yield* Effect.promise(() => desktopDetachSubscribed.promise);
        desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
        let end = yield* Queue.take(viewer.output);
        while (end._tag !== "reconnect" && end._tag !== "gone")
          end = yield* Queue.take(viewer.output);
        const replacement = yield* browser.attachViewer(viewerInput(tabId, false));
        const next = desktopConnections[1]!.context;
        expect(old.page.isClosed()).toBe(false);
        for (const operation of ["snapshot", "recordingStart", "recordingStop"] as const) {
          expect(
            yield* broker
              .invoke({ scope: asSession("observer"), tabId, operation, input: {} })
              .pipe(Effect.flip, Effect.orDie),
          ).toMatchObject({ outcome: "not_started" });
        }
        expect(
          next.sessions.some((session) =>
            session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot"),
          ),
        ).toBe(false);
        expect(
          (yield* Queue.takeAll(replacement.output)).some((event) => event._tag === "frame"),
        ).toBe(false);
        expect(yield* recordingStatus(broker, tabId)).toMatchObject({
          recording: { state: "unknown" },
        });
        if (mode === "confirm") {
          stop.resolve({});
          yield* Fiber.join(stopping);
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "idle" },
          });
          yield* recordingStart(broker, tabId);
        } else {
          if (mode === "closed") old.disconnect();
          stop.reject(new Error("native stop error"));
          yield* recordingStatus(broker, tabId);
          if (mode === "closed") expect(stopping.pollUnsafe()).toBeUndefined();
          else
            expect(yield* Fiber.join(stopping)).toMatchObject({
              _tag: "Failure",
              failure: { outcome: "unknown" },
            });
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "unknown" },
          });
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("queued start becomes inert at its deadline and does not clear the next start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      sessionHook = async (session, index) => {
        if (index !== 2) return;
        const send = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          if (method === "Page.captureScreenshot") {
            entered.resolve();
            await held.promise;
          }
          return send(method, input);
        });
      };
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Effect.forkScoped);
      yield* Effect.promise(() => entered.promise);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const prepared = Promise.withResolvers<void>();
        encoderGate = async (script) => {
          if (typeof script === "string") prepared.resolve();
        };
        const a = yield* recordingStart(broker, tabId, 100).pipe(Effect.result, Effect.forkScoped);
        yield* Effect.promise(() => prepared.promise);
        yield* recordingStatus(broker, tabId);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
        expect(yield* Fiber.join(a)).toMatchObject({
          _tag: "Failure",
          failure: { outcome: "not_started" },
        });
        sessionHook = null;
        encoderGate = null;
        const b = yield* recordingStart(broker, tabId).pipe(Effect.forkScoped);
        held.resolve();
        yield* Fiber.join(viewer);
        yield* Fiber.join(b);
        expect(
          encoders[0]!.evaluate.mock.calls.filter(([script]) => typeof script === "function"),
        ).toHaveLength(0);
        expect(yield* recordingStatus(broker, tabId)).toMatchObject({
          recording: { state: "active" },
        });
      } finally {
        held.resolve();
        vi.useRealTimers();
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "replacing the tab during a status title read publishes unknown without the old start timestamp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        desktopRendersNext = true;
        desktopPageUrl = "http://localhost/status";
        const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
        const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
        const tabId = PreviewTabId.make(opened.tabId);
        yield* recordingStart(broker, tabId);
        const title = Promise.withResolvers<string>();
        const entered = Promise.withResolvers<void>();
        desktopConnections[0]!.context.page.title.mockImplementation(() => {
          entered.resolve();
          return title.promise;
        });
        const status = yield* recordingStatus(broker, tabId).pipe(Effect.forkScoped);
        yield* Effect.promise(() => entered.promise);
        yield* Effect.promise(() => desktopDetachSubscribed.promise);
        desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
        let end = yield* Queue.take(viewer.output);
        while (end._tag !== "reconnect" && end._tag !== "gone")
          end = yield* Queue.take(viewer.output);
        desktopPageUrl = "http://localhost/replacement";
        yield* browser.attachViewer(viewerInput(tabId, false));
        title.resolve("stale");
        const result = yield* Fiber.join(status);
        expect(result.url).toBe(desktopPageUrl);
        expect(result.title).toBeNull();
        expect(result.recording).toEqual({ state: "unknown" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "manager retirement with a submitted start and a live native page is routing evidence only",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        desktopRendersNext = true;
        const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
        yield* browser.attachViewer(viewerInput(opened.tabId, false));
        const tabId = PreviewTabId.make(opened.tabId);
        const start = Promise.withResolvers<void>();
        const submitted = Promise.withResolvers<void>();
        sessionHook = async (session, index) => {
          if (index !== 3) return; // Main CDP, viewer CDP, then recorder CDP.
          const send = session.send.getMockImplementation()!;
          session.send.mockImplementation(async (method, input) => {
            if (method === "Page.startScreencast") {
              submitted.resolve();
              await start.promise;
            }
            return send(method, input);
          });
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const recording = yield* recordingStart(broker, tabId, 100).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          yield* Effect.promise(() => submitted.promise);
          desktopConnections[0]!.context.page.exposeFunction.mockRejectedValueOnce(
            new Error("Desktop page unavailable"),
          );
          yield* manager.close({ threadId: scope.thread.threadId, tabId });
          yield* Effect.promise(() => desktopReleased.promise);
          expect(desktopConnections[0]!.context.page.isClosed()).toBe(false);
          expect(recording.pollUnsafe()).toBeUndefined();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1100));
          expect(yield* Fiber.join(recording)).toMatchObject({
            _tag: "Failure",
            failure: { outcome: "unknown" },
          });
          expect(yield* broker.readRecordingOperation({ scope, input: { tabId } })).toMatchObject({
            result: { status: "unknown" },
          });
        } finally {
          start.resolve();
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "abandonment closes only its encoder and settles a rejected first-frame evaluate after the tab command answered",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const frame = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        encoderGate = async (script) => {
          if (typeof script === "function" && script.toString().includes("__t3Recorder.frame")) {
            entered.resolve();
            await frame.promise;
          }
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const start = yield* recordingStart(broker, tabId, 100).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          yield* Effect.promise(() => entered.promise);
          encoders[0]!.close.mockImplementation(async () => {
            frame.reject(new Error("encoder closed"));
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
          expect(yield* Fiber.join(start)).toMatchObject({
            _tag: "Failure",
            failure: { outcome: "reported" },
          });
          expect(yield* recordingStatus(broker, tabId)).toMatchObject({
            recording: { state: "idle" },
          });
          expect(contexts[0]!.page.close).not.toHaveBeenCalled();
          expect(contexts[0]!.sessions).toHaveLength(1);
        } finally {
          encoderGate = null;
          frame.resolve();
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(
  (["scratch", "script", "queue", "capture", "frame", "session", "start"] as const).flatMap(
    (held) =>
      (["close", "drop", "replace"] as const).flatMap((retirement) =>
        (["before", "after"] as const).map((order) => ({ held, retirement, order })),
      ),
  ),
)(
  "start-await matrix $held/$retirement/$order deadline preserves physical ownership",
  ({ held, retirement, order }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        const desktop = retirement !== "close";
        let tabId: PreviewTabId;
        let owner: ReturnType<typeof makeContext>;
        let routingViewer: ServerBrowser.ServerBrowserViewer | undefined;
        if (desktop) {
          yield* Effect.yieldNow;
          desktopRendersNext = true;
          const opened = yield* manager.open({
            threadId: scope.thread.threadId,
            runtime: "server",
          });
          tabId = PreviewTabId.make(opened.tabId);
          routingViewer = yield* browser.attachViewer(viewerInput(tabId, false));
          owner = desktopConnections[0]!.context;
        } else {
          tabId = (yield* ready).tabId;
          owner = contexts[0]!;
        }
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        let recorder: ReturnType<typeof makeSession> | undefined;
        let oldEncoder: ReturnType<typeof makeEncoderPage> | undefined;
        const inert = held === "scratch" || held === "script" || held === "queue";
        const hold = async () => {
          entered.resolve();
          await gate.promise;
        };
        if (held === "scratch") {
          scratchGate = gate;
          scratchEntered = entered;
        }
        if (held === "script" || held === "frame")
          encoderGate = async (script) => {
            if (
              (held === "script" && typeof script === "string") ||
              (held === "frame" &&
                typeof script === "function" &&
                script.toString().includes("__t3Recorder.frame"))
            ) {
              oldEncoder = encoders[0];
              await hold();
            }
          };
        if (held === "capture") {
          const main = owner.sessions[0]!;
          const send = main.send.getMockImplementation()!;
          main.send.mockImplementation(async (method, input) => {
            if (method === "Page.captureScreenshot") await hold();
            return send(method, input);
          });
        }
        const nextSession = owner.sessions.length + 1;
        sessionHook = async (session, index) => {
          if (index !== nextSession) return;
          if (held === "session") {
            recorder = session;
            await hold();
          }
          if (held === "start" || held === "queue") {
            recorder = session;
            const send = session.send.getMockImplementation()!;
            session.send.mockImplementation(async (method, input) => {
              if (method === (held === "queue" ? "Page.captureScreenshot" : "Page.startScreencast"))
                await hold();
              return send(method, input);
            });
          }
        };
        let queuedViewer:
          | Fiber.Fiber<
              ServerBrowser.ServerBrowserViewer,
              ServerBrowser.ServerBrowserLaunchError | ServerBrowser.ServerBrowserTabNotFoundError
            >
          | undefined;
        if (held === "queue") {
          queuedViewer = yield* browser
            .attachViewer(viewerInput(tabId, false))
            .pipe(Effect.forkScoped);
          yield* Effect.promise(() => entered.promise);
          const prepared = Promise.withResolvers<void>();
          encoderGate = async (script) => {
            if (typeof script === "string") prepared.resolve();
          };
          scratchEntered = prepared;
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const a = yield* recordingStart(broker, tabId, 100).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          if (held === "queue") yield* Effect.promise(() => scratchEntered!.promise);
          else yield* Effect.promise(() => entered.promise);
          yield* recordingStatus(broker, tabId);
          oldEncoder ??= encoders[0];
          if (order === "after") yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
          if (retirement === "close") yield* Effect.promise(() => owner.page.close());
          else {
            yield* Effect.promise(() => desktopDetachSubscribed.promise);
            if (retirement === "drop") {
              owner.page.exposeFunction.mockRejectedValueOnce(
                new Error("Desktop page unavailable"),
              );
              yield* manager.close({ threadId: scope.thread.threadId, tabId });
              yield* Effect.promise(() => desktopReleased.promise);
            } else desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
            let end = yield* Queue.take(routingViewer!.output);
            while (end._tag !== "gone" && end._tag !== "reconnect")
              end = yield* Queue.take(routingViewer!.output);
            expect(owner.page.isClosed()).toBe(false);
          }
          scratchGate = null;
          scratchEntered = null;
          encoderGate = null;
          sessionHook = null;
          if (retirement === "replace") yield* browser.attachViewer(viewerInput(tabId, false));
          if (order === "before") yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
          if (inert) {
            expect(a.pollUnsafe()).toBeDefined();
            expect(yield* Fiber.join(a)).toMatchObject({
              _tag: "Failure",
              failure: { outcome: "not_started" },
            });
          } else {
            expect(a.pollUnsafe()).toBeUndefined();
            if (retirement === "replace") {
              expect(yield* recordingStatus(broker, tabId)).toMatchObject({
                recording: { state: "unknown" },
              });
              for (const operation of ["snapshot", "recordingStart", "recordingStop"] as const) {
                expect(
                  yield* broker
                    .invoke({ scope: asSession("observer"), tabId, operation, input: {} })
                    .pipe(Effect.result),
                ).toMatchObject({ _tag: "Failure", failure: { outcome: "not_started" } });
              }
            }
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1100));
            expect(yield* Fiber.join(a)).toMatchObject({
              _tag: "Failure",
              failure: { outcome: "unknown" },
            });
          }
          let b: unknown;
          if (inert && retirement === "replace") b = yield* recordingStart(broker, tabId);
          const oldSends = owner.sessions.map((session) => session.send.mock.calls.length);
          gate.resolve();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          if (queuedViewer) yield* Fiber.join(queuedViewer).pipe(Effect.result);
          expect(oldEncoder ?? encoders.at(-1)!).toBeDefined();
          expect((oldEncoder ?? encoders.at(-1)!).close).toHaveBeenCalled();
          if (inert) {
            // A queue predecessor may complete its own capture; A itself never captures or encodes.
            expect(
              (oldEncoder ?? encoders.at(-1)!).evaluate.mock.calls.filter(
                ([script]) => typeof script === "function",
              ),
            ).toHaveLength(0);
          }
          if (held === "session") {
            expect(recorder!.detach).toHaveBeenCalled();
            expect(
              recorder!.send.mock.calls.some(([method]) => method === "Page.startScreencast"),
            ).toBe(false);
          }
          if (held === "start")
            expect(
              recorder!.send.mock.calls.filter(([method]) => method === "Page.stopScreencast"),
            ).toHaveLength(1);
          if (b) {
            expect(yield* recordingStatus(broker, tabId)).toMatchObject({
              recording: { state: "active", startedAt: (b as { startedAt: string }).startedAt },
            });
            if (held !== "queue")
              expect(owner.sessions.map((session) => session.send.mock.calls.length)).toEqual(
                oldSends,
              );
            const count = encoders.length;
            yield* recordingStart(broker, tabId, 10);
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20));
            expect(encoders).toHaveLength(count);
            expect(yield* recordingStatus(broker, tabId)).toMatchObject({
              recording: { state: "active" },
            });
          } else if (retirement === "replace") {
            expect(yield* broker.readRecordingOperation({ scope, input: { tabId } })).toMatchObject(
              {
                result: { status: "settled", reportedOutcome: "failure" },
              },
            );
            expect(yield* recordingStatus(broker, tabId)).toMatchObject({
              recording: { state: "idle" },
            });
            yield* recordingStart(broker, tabId);
          }
        } finally {
          gate.resolve();
          scratchGate = null;
          encoderGate = null;
          sessionHook = null;
          vi.useRealTimers();
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("inside-lock duplicate restores the active attempt and attaches no deadline to it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const start = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      sessionHook = async (session, index) => {
        if (index !== 2) return;
        const send = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          if (method === "Page.startScreencast") {
            entered.resolve();
            await start.promise;
          }
          return send(method, input);
        });
      };
      // Exercise the defensive capture-lock race directly; normal agent admission serializes these calls.
      const admission = vi
        .spyOn(SessionControl.prototype, "agent")
        .mockImplementation((_id, run) => run());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const first = yield* recordingStart(broker, tabId).pipe(Effect.forkScoped);
        yield* Effect.promise(() => entered.promise);
        const prepared = Promise.withResolvers<void>();
        encoderGate = async (script) => {
          if (typeof script === "string") prepared.resolve();
        };
        const duplicate = yield* recordingStart(broker, tabId, 100).pipe(Effect.forkScoped);
        yield* Effect.promise(() => prepared.promise);
        yield* recordingStatus(broker, tabId);
        expect(encoders).toHaveLength(2);
        expect(contexts[0]!.sessions).toHaveLength(2);
        start.resolve();
        const active = yield* Fiber.join(first);
        expect(yield* Fiber.join(duplicate)).toEqual(active);
        expect(encoders[1]!.close).toHaveBeenCalled();
        expect(encoders[0]!.close).not.toHaveBeenCalled();
        const recorder = contexts[0]!.sessions[1]!;
        const sends = recorder.send.mock.calls.length;
        expect(yield* recordingStart(broker, tabId, 10)).toEqual(active);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1100));
        expect(recorder.send.mock.calls).toHaveLength(sends);
        expect(encoders).toHaveLength(2);
        expect(yield* recordingStatus(broker, tabId)).toMatchObject({
          recording: { state: "active", startedAt: (active as { startedAt: string }).startedAt },
        });
      } finally {
        start.resolve();
        admission.mockRestore();
        vi.useRealTimers();
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("held accepted=false completion released after B is active cannot send or clear B", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const start = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const frameResult = Promise.withResolvers<boolean>();
      const frameEntered = Promise.withResolvers<void>();
      const native = { active: false };
      const sessions: ReturnType<typeof makeSession>[] = [];
      sessionHook = async (session, index) => {
        if (index < 2) return;
        sessions.push(session);
        session.send.mockImplementation(async (method) => {
          if (method === "Page.startScreencast") {
            native.active = true;
            if (index === 2) {
              entered.resolve();
              await start.promise;
            }
          }
          if (method === "Page.stopScreencast") native.active = false;
          return {};
        });
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const a = yield* recordingStart(broker, tabId, 100).pipe(Effect.result, Effect.forkScoped);
        yield* Effect.promise(() => entered.promise);
        const encoder = encoders[0]!;
        const evaluate = encoder.evaluate.getMockImplementation()!;
        encoder.evaluate.mockImplementation((script, arg) => {
          if (typeof script === "function" && script.toString().includes("__t3Recorder.frame")) {
            frameEntered.resolve();
            return frameResult.promise;
          }
          return evaluate(script, arg);
        });
        const frame = { data: "ZnJhbWU=", metadata: { deviceWidth: 1280 }, sessionId: 1 };
        sessions[0]!.emit("Page.screencastFrame", frame);
        yield* Effect.promise(() => frameEntered.promise);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
        expect(a.pollUnsafe()).toBeUndefined();
        start.resolve();
        expect(yield* Fiber.join(a)).toMatchObject({ _tag: "Failure" });
        const b = yield* recordingStart(broker, tabId);
        expect(native.active).toBe(true);
        const sends = sessions.map((session) => session.send.mock.calls.length);
        const writes = encoder.evaluate.mock.calls.length;
        // B's unsessioned frame also reaches the revoked A listener.
        sessions[0]!.emit("Page.screencastFrame", frame);
        frameResult.resolve(false);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        expect(sessions.map((session) => session.send.mock.calls.length)).toEqual(sends);
        expect(encoder.evaluate.mock.calls).toHaveLength(writes);
        expect(native.active).toBe(true);
        expect(yield* recordingStatus(broker, tabId)).toMatchObject({
          recording: { state: "active", startedAt: (b as { startedAt: string }).startedAt },
        });
      } finally {
        start.resolve();
        frameResult.resolve(false);
        vi.useRealTimers();
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file picker replaces a stalled viewer backlog instead of being dropped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const accept = Promise.withResolvers<string>();
      const offered = page.emitAsync("filechooser", {
        isMultiple: () => false,
        element: () => ({ ...fileChooserElement(".csv"), getAttribute: () => accept.promise }),
        setFiles: async () => {},
      });
      yield* Queue.clear(viewer.output);
      yield* stallViewer(viewer, { _tag: "viewport", width: 1, height: 1 });
      accept.resolve(".csv");
      yield* Effect.promise(() => offered);
      const retained = yield* Queue.clear(viewer.output);
      expect(retained).toEqual([
        expect.objectContaining({ _tag: "fileChooser", accept: ".csv" }),
        { _tag: "viewport", width: 1, height: 1 },
      ]);
      expect(retained.filter((item) => item._tag === "fileChooser")).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("control updates replace a stalled viewer backlog in the order they happen", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* Queue.clear(viewer.output);
      const drainedFrames = stallViewer(viewer);
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "releaseControl" });
      yield* drainedFrames;
      const retained = yield* Queue.clear(viewer.output);
      expect(retained.length).toBeLessThanOrEqual(64);
      expect(retained.some((item) => item._tag === "frame")).toBe(false);
      const controls = retained.flatMap((item) =>
        item._tag === "control" ? [item.controller] : [],
      );
      expect(controls[0]).toBe("you");
      expect(controls.at(-1)).not.toBe("you");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("stalled state compaction retains only the latest viewport and control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* Queue.clear(viewer.output);
      yield* stallViewer(viewer, { _tag: "viewport", width: 1, height: 1 });
      yield* viewer.input({ type: "releaseControl" });
      // Leave the earlier viewport/control in the queue, then force another
      // compaction with newer state while the viewer remains stalled.
      yield* stallViewer(viewer, { _tag: "viewport", width: 2, height: 3 });
      yield* viewer.input({ type: "takeControl" });
      const retained = yield* Queue.clear(viewer.output);
      expect(retained).toEqual([
        expect.objectContaining({ _tag: "control", controller: "you" }),
        { _tag: "viewport", width: 2, height: 3 },
      ]);
      expect(retained.length).toBeLessThanOrEqual(64);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent's tabs stop at the limit until an unwatched idle tab closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 8; count += 1) yield* open;
      expect(yield* Effect.flip(open)).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabLimit",
      });
      yield* broker.invoke({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const later = (yield* Clock.currentTimeMillis) + 31 * 60 * 1000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      const browser = yield* ServerBrowser.ServerBrowser;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const reopened = yield* open;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [tabId, reopened.tabId].toSorted(),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent answers the page's file picker or sets files on a file input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const upload = (input: Record<string, unknown>) =>
        broker.invoke<void>({ scope, tabId, operation: "upload", input });
      expect(yield* Effect.flip(upload({ paths: ["/tmp/a.csv"] }))).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
      });
      const setFiles = vi.fn(async (_files: unknown) => {});
      yield* Effect.promise(() =>
        page.emitAsync("filechooser", {
          isMultiple: () => false,
          element: () => fileChooserElement(".csv"),
          setFiles,
        }),
      );
      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      const opened = yield* status;
      expect(opened.fileChooser).toEqual({ multiple: false, accept: ".csv" });
      yield* Effect.flip(upload({ paths: ["/tmp/a.csv", "/tmp/b.csv"] }));
      yield* upload({ paths: ["/tmp/a.csv"] });
      expect(setFiles).toHaveBeenCalledExactlyOnceWith(["/tmp/a.csv"], expect.anything());
      expect((yield* status).fileChooser).toBeNull();

      const setInputFiles = vi.fn(async () => {});
      page.locator.mockReturnValue({ setInputFiles } as never);
      yield* upload({ paths: ["/tmp/b.csv"], locator: "input[type=file]" });
      expect(page.locator).toHaveBeenLastCalledWith("input[type=file]");
      expect(setInputFiles).toHaveBeenCalledWith(["/tmp/b.csv"], expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("viewers see the agent's pointer move to its target and click there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const click = vi.fn(async () => {});
      page.locator.mockReturnValue({
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 100, y: 40, width: 80, height: 20 }),
        click,
      } as never);
      yield* broker.invoke({ scope, tabId, operation: "click", input: { locator: "#go" } });
      const pointers = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "pointer",
      );
      expect(pointers).toEqual([
        expect.objectContaining({ phase: "move", x: 140, y: 50 }),
        expect.objectContaining({ phase: "click", x: 140, y: 50 }),
      ]);
      expect(click).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("drives the desktop's own page for a tab the desktop renders", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      expect(desktopConnections.map((connection) => connection.endpoint)).toEqual([
        `ws://desktop/${opened.tabId}`,
      ]);
      expect(contexts).toEqual([]);
      const page = desktopConnections[0]!.context.page;
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "resize", width: 390, height: 844 });
      expect(page.setViewportSize).not.toHaveBeenCalled();
      yield* viewer.input({ type: "releaseControl" });
      const evaluated = yield* broker.invoke({
        scope: asSession("agent-desktop"),
        operation: "status",
        input: {},
        tabId: PreviewTabId.make(opened.tabId),
      });
      expect(evaluated).toMatchObject({
        tabId: opened.tabId,
        selectedClient: { runtimeIdentity: desktopRuntimeIdentity },
      });
      yield* manager.close({ threadId: scope.thread.threadId, tabId: opened.tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      expect(page.close).toHaveBeenCalledExactlyOnceWith({ runBeforeUnload: true });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop page the desktop takes back reconnects instead of closing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      // The server's listener subscribes in its own fiber; detach once it is there.
      yield* Effect.promise(() => desktopDetachSubscribed.promise);
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      let end = yield* Queue.take(viewer.output);
      while (end._tag !== "reconnect" && end._tag !== "gone")
        end = yield* Queue.take(viewer.output);
      expect(end._tag).toBe("reconnect");
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toContain(opened.tabId);
      yield* browser.attachViewer(viewerInput(opened.tabId, false));
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a full server takes back the slot of the longest idle agent tab nobody views", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const open = (providerSessionId: string) => {
        desktopRendersNext = true;
        return broker.invoke<PreviewAutomationStatus>({
          scope: asSession(providerSessionId),
          operation: "open",
          input: { reuseExistingTab: false, open: false },
        });
      };
      const opened: Array<string> = [];
      for (let index = 0; index < 32; index++) {
        now.mockReturnValue(index);
        opened.push((yield* open(`agent-${Math.floor(index / 8)}`)).tabId!);
      }

      now.mockReturnValue(100);
      yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-observer"),
        operation: "status",
        tabId: PreviewTabId.make(opened[0]!),
        input: {},
      });

      // Inside the idle window every desktop tab keeps its slot.
      now.mockReturnValue(29 * 60 * 1000);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);

      now.mockReturnValue(31 * 60 * 1000);
      // A session at its own limit couldn't use a freed slot, so nothing closes for it.
      expect(yield* open("agent-3").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      // Tabs a desktop window shows keep their slots however long they sit idle.
      for (const tabId of opened) shownDesktopTabs.add(tabId);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      shownDesktopTabs.clear();
      shownDesktopTabs.add(opened[1]!);
      desktopConnections[2]!.context.page.beforeUnload = "listen";
      const events = yield* manager.subscribeEvents;
      const releases = yield* Queue.unbounded<string>();
      const recordRelease = (tabId: string) => Queue.offerUnsafe(releases, tabId);
      desktopDetaches.on("release", recordRelease);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => desktopDetaches.off("release", recordRelease)),
      );
      const fresh = yield* open("agent-new");
      expect(fresh.tabId).toBeDefined();
      expect(yield* Queue.take(releases)).toBe(opened[2]);
      expect(desktopConnections[2]!.context.page.unloadEvents).toEqual([
        "beforeunload",
        "pagehide",
        "visibilitychange",
      ]);
      yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed" && event.tabId === opened[2]),
        Stream.runHead,
      );
      expect(releasedDesktopTabs).toEqual([opened[2]]);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [...opened.filter((tabId) => tabId !== opened[2]), fresh.tabId!].toSorted(),
      );

      // A second open must reclaim a different tab while the first page is unloading.
      const closingPage = desktopConnections[3]!.context.page;
      closingPage.beforeUnload = "listen";
      closingPage.unloadGate = Promise.withResolvers<void>();
      const closeRequests = yield* Queue.unbounded<void>();
      const close = manager.close;
      const closeSpy = vi
        .spyOn(manager, "close")
        .mockImplementation((input) =>
          Queue.offer(closeRequests, undefined).pipe(Effect.andThen(close(input))),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => closeSpy.mockRestore()));
      const firstOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      yield* Effect.promise(() => closingPage.pagehideWatched.promise);
      const secondOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      closingPage.unloadGate.resolve();
      const concurrent = yield* Effect.all([Fiber.join(firstOpen), Fiber.join(secondOpen)]);
      expect(concurrent.every((status) => status.available)).toBe(true);
      const remaining = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(remaining).toHaveLength(32);
      const closedBeforeReturn = yield* Deferred.make<void>();
      const finishClose = yield* Deferred.make<void>();
      let heldClose = false;
      closeSpy.mockImplementation((input) => {
        const hold = !heldClose;
        heldClose = true;
        return close(input).pipe(
          Effect.andThen(
            hold
              ? Deferred.succeed(closedBeforeReturn, undefined).pipe(
                  Effect.andThen(Deferred.await(finishClose)),
                )
              : Effect.void,
          ),
        );
      });
      const reclaimingOpen = yield* open("agent-reclaiming").pipe(Effect.forkScoped);
      yield* Deferred.await(closedBeforeReturn);
      const takingFreedSlot = yield* open("agent-taking-free-slot");
      expect(takingFreedSlot.available).toBe(true);
      yield* Deferred.succeed(finishClose, undefined);
      expect((yield* Fiber.join(reclaimingOpen)).available).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(32);
      expect(remaining.some((session) => session.tabId === opened[3])).toBe(false);
      expect(remaining.some((session) => session.tabId === opened[4])).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

const certificateError = {
  url: "https://device.local/",
  code: -202,
  description: "ERR_CERT_AUTHORITY_INVALID",
};
const dataUrl = `data:text/html,${"PAYLOAD".repeat(300)}`;

it.effect("reports why a page failed to load while the tab shows the error page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const request = {
        url: () => certificateError.url,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_CERT_AUTHORITY_INVALID" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      const snapshot = () =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");
      page.emit("request", request);
      page.emit("requestfailed", request);
      page.url = () => "chrome-error://chromewebdata/";
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      expect(yield* snapshot()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      const subframeRequest = {
        ...request,
        url: () => "https://frame.local/",
        frame: () => ({}),
      };
      page.emit("request", subframeRequest);
      page.emit("requestfailed", subframeRequest);
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      // Clearing must happen before the next navigation replaces the error page.
      page.emit("request", { ...request, url: () => "https://device.local/login" });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");

      const dataRequest = { ...request, url: () => dataUrl };
      page.emit("request", dataRequest);
      page.emit("requestfailed", dataRequest);
      expect((yield* status()).loadError?.url).toBe("data:text/html,…");
      initialNavigation = async () => {
        page.emit("request", request);
        page.emit("requestfailed", request);
      };
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: certificateError.url },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("preview_open rejects a desktop navigation that failed before automation attached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const channel = yield* DesktopChannel.DesktopBrowserChannel;
      desktopRendersNext = true;
      desktopPageUrl = "chrome-error://chromewebdata/";
      const failure = {
        ...certificateError,
        url: "https://user:secret@device.local/?token=private#fragment",
      };
      using _failure = vi.spyOn(channel, "loadFailure").mockReturnValue(failure);
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: failure.url, reuseExistingTab: false, open: false },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
      expect(JSON.stringify(error)).not.toMatch(/secret|private|fragment/);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a popup opens in its opener's appearance and names its opener", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        colorScheme: "dark",
      });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const events = yield* manager.subscribeEvents;
      contexts[0]!.page.emit("popup", makeContext().page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      expect(event.snapshot.colorScheme).toBe("dark");
      expect(event.snapshot.openerTabId).toBe(opened.tabId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a popup that loaded before it was adopted reports success", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const events = yield* manager.subscribeEvents;
      const popup = makeContext().page;
      popup.commit("http://localhost:5173/popup");
      contexts[0]!.page.emit("popup", popup);
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated" || event.snapshot.navStatus._tag !== "Success")
        event = yield* PubSub.take(events);
      expect(event.snapshot.openerTabId).toBe(opened.tabId);
      expect(event.snapshot.navStatus).toMatchObject({ url: "http://localhost:5173/popup" });
    }),
  ).pipe(Effect.provide(layer)),
);

// Jones: private sign-in hands a tab to the person; agents can neither see it nor take it back.
const privateStatus = (tabId: PreviewTabId, caller = scope) =>
  Effect.gen(function* () {
    const broker = yield* Broker.PreviewAutomationBroker;
    return yield* broker.invoke<PreviewAutomationStatus>({
      scope: caller,
      tabId,
      operation: "status",
      input: {},
    });
  });
const recordedFrames = (encoder: ReturnType<typeof makeEncoderPage>) =>
  encoder.evaluate.mock.calls.flatMap(([script, arg]) =>
    typeof script === "function" && Array.isArray(arg) ? [String(arg[0])] : [],
  );

it.effect(
  "Jones: an agent hands a tab over for private sign-in and can neither see, use nor end it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/private-login" },
        });
        const sibling = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-b"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const siblingTabId = PreviewTabId.make(sibling.tabId!);
        const handed = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "privateSignIn",
          input: {},
        });
        expect(handed).toMatchObject({
          tabId,
          url: null,
          title: null,
          privacyMode: "private",
          control: { owner: "human" },
        });
        for (const hidden of ["downloads", "viewport", "dialog", "fileChooser", "loadError"])
          expect(handed).not.toHaveProperty(hidden);
        // Every status hides the private tab's address, including another tab's list of tabs.
        for (const status of [
          handed,
          yield* privateStatus(tabId),
          yield* privateStatus(tabId, asSession("agent-b")),
          yield* privateStatus(siblingTabId, asSession("agent-b")),
        ]) {
          expect(JSON.stringify(status)).not.toContain("private-login");
          expect(status.tabs).toContainEqual(
            expect.objectContaining({ tabId, url: null, privacyMode: "private" }),
          );
        }
        expect((yield* privateStatus(siblingTabId, asSession("agent-b"))).privacyMode).toBe(
          undefined,
        );

        page.goto.mockClear();
        page.ariaSnapshot.mockClear();
        for (const session of contexts[0]!.sessions) session.send.mockClear();
        for (const [operation, input] of [
          ["snapshot", {}],
          ["waitFor", { text: "Welcome" }],
          ["evaluate", { expression: "document.cookie" }],
          ["click", { x: 1, y: 1 }],
          ["type", { text: "typed" }],
          ["press", { key: "Enter" }],
          ["navigate", { url: "http://localhost:5173/elsewhere" }],
          ["setColorScheme", { colorScheme: "dark" }],
          ["recordingStart", {}],
          ["saveDownload", { downloadId: "download-1" }],
          ["open", { reuseExistingTab: true, show: false }],
        ] as const) {
          const refused = yield* broker
            .invoke<void>({ scope, tabId, operation, input })
            .pipe(Effect.flip);
          expect(refused, operation).toMatchObject({
            _tag: "PreviewAutomationControlInterruptedError",
            reason: "privateTakeover",
          });
        }
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.ariaSnapshot).not.toHaveBeenCalled();
        for (const session of contexts[0]!.sessions)
          expect(session.send).not.toHaveBeenCalledWith(
            "Page.captureScreenshot",
            expect.anything(),
          );

        // Handing it over again changes nothing; a viewer that does not hold control cannot end it.
        expect(
          yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "privateSignIn",
            input: {},
          }),
        ).toMatchObject({ privacyMode: "private", url: null });
        const watcher = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* watcher.input({ type: "releaseControl" });
        expect((yield* privateStatus(tabId)).privacyMode).toBe("private");

        // The person ends it by releasing control in the browser panel.
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        const held = (yield* Queue.clear(viewer.output)).filter((item) => item._tag === "control");
        expect(held.at(-1)).toMatchObject({ controller: "you", privacyMode: "private" });
        yield* viewer.input({ type: "releaseControl" });
        const released = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control",
        );
        expect(released.at(-1)).toMatchObject({ controller: "agent" });
        expect(released.at(-1)).not.toHaveProperty("privacyMode");
        const after = yield* privateStatus(tabId);
        expect(after).toMatchObject({
          url: "http://localhost:5173/private-login",
          title: "test page",
        });
        expect(after.privacyMode).toBeUndefined();
        expect(after.tabs?.find((entry) => entry.tabId === tabId)).toMatchObject({
          url: "http://localhost:5173/private-login",
        });
        yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "Jones: a person signs in privately from the browser panel, and only their release ends it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/account" },
        });
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* browser
          .attachViewer(viewerInput(tabId, true))
          .pipe(Scope.provide(viewerScope));
        yield* first.input({ type: "takeControl", privacyMode: "private" });
        expect(
          (yield* Queue.clear(first.output)).filter((item) => item._tag === "control").at(-1),
        ).toMatchObject({ controller: "you", privacyMode: "private" });
        expect(yield* privateStatus(tabId)).toMatchObject({ url: null, privacyMode: "private" });
        // Disconnecting gives up control but not privacy: agents stay out until a person releases it.
        yield* Scope.close(viewerScope, Exit.void);
        expect(yield* privateStatus(tabId)).toMatchObject({ url: null, privacyMode: "private" });
        expect(
          yield* broker
            .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "1" } })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "privateTakeover" });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        expect((yield* privateStatus(tabId)).privacyMode).toBe("private");
        yield* viewer.input({ type: "releaseControl" });
        expect(yield* privateStatus(tabId)).toMatchObject({
          url: "http://localhost:5173/account",
        });
        expect(
          yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("Jones: an ordinary takeover leaves the tab readable to agents", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173/home" },
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const held = (yield* Queue.clear(viewer.output)).filter((item) => item._tag === "control");
      expect(held.at(-1)).toMatchObject({ controller: "you" });
      expect(held.at(-1)).not.toHaveProperty("privacyMode");
      const status = yield* privateStatus(tabId);
      expect(status).toMatchObject({ url: "http://localhost:5173/home", title: "test page" });
      expect(status.privacyMode).toBeUndefined();
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.privacyMode).toBeUndefined();
      yield* viewer.input({ type: "releaseControl" });
      expect(
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
      ).toBe("evaluated");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("Jones: a recording keeps no frame of a tab while it is private", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const fs = yield* FileSystem.FileSystem;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      const recorder = contexts[0]!.sessions.at(-1)!;
      const encoder = encoders[0]!;
      const shown = Buffer.from("before sign-in").toString("base64");
      recorder.emit("Page.screencastFrame", { data: shown, sessionId: 1, metadata: {} });
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(recordedFrames(encoder)).toContain(shown)),
      );

      yield* broker.invoke({ scope, tabId, operation: "privateSignIn", input: {} });
      const typed = Buffer.from("typing a password").toString("base64");
      recorder.emit("Page.screencastFrame", { data: typed, sessionId: 2, metadata: {} });
      // Chromium is still acknowledged, so the screencast resumes once sign-in ends.
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          expect(recorder.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 2 }),
        ),
      );
      expect(
        yield* broker
          .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "privateTakeover" });

      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "releaseControl" });
      const artifact = yield* broker.invoke<{ path: string }>({
        scope,
        tabId,
        operation: "recordingStop",
        input: {},
      });
      expect(recordedFrames(encoder)).not.toContain(typed);
      expect(yield* fs.readFileString(artifact.path)).not.toContain("typing a password");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "Jones: a saved download outlives its tab, and only a retained download id is saved",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        contexts[0]!.page.emit("download", {
          failure: async () => null,
          delete: async () => {},
          saveAs: (target: string) => NodeFSP.writeFile(target, "a,b"),
          suggestedFilename: () => "report.csv",
          url: () => "https://example.test/report.csv",
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        yield* viewer.input({ type: "releaseControl" });
        const retained = (yield* privateStatus(tabId)).downloads ?? [];
        expect(retained).toEqual([
          expect.objectContaining({ id: offered.id, fileName: "report.csv", sizeBytes: 3 }),
        ]);

        // Only the id of a download this tab retains is accepted, never a path.
        for (const downloadId of ["guess", `../${offered.id}`, retained[0]!.path]) {
          expect(
            yield* broker
              .invoke<void>({ scope, tabId, operation: "saveDownload", input: { downloadId } })
              .pipe(Effect.flip),
            downloadId,
          ).toMatchObject({ _tag: "PreviewAutomationExecutionError" });
        }
        const saved = yield* broker.invoke<PreviewSavedDownload>({
          scope,
          tabId,
          operation: "saveDownload",
          input: { downloadId: offered.id },
        });
        expect(saved).toMatchObject({
          tabId,
          downloadId: offered.id,
          fileName: "report.csv",
          sizeBytes: 3,
        });
        expect(path.dirname(saved.path)).toBe(path.resolve(config.attachmentsDir));
        expect(path.basename(saved.path)).toBe(`${saved.id}.csv`);
        expect(parseThreadSegmentFromAttachmentId(saved.id)).toBe(
          toSafeThreadAttachmentSegment(scope.thread.threadId),
        );
        expect(yield* fs.readDirectory(config.attachmentsDir)).toEqual([path.basename(saved.path)]);
        if ((yield* HostProcess.Platform) !== "win32")
          expect((yield* fs.stat(saved.path)).mode & 0o777).toBe(0o600);

        yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
        yield* Effect.promise(() =>
          vi.waitFor(async () =>
            expect(
              await NodeFSP.access(retained[0]!.path).then(
                () => true,
                () => false,
              ),
            ).toBe(false),
          ),
        );
        expect(yield* fs.readFileString(saved.path)).toBe("a,b");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "Jones: download promotion copies only an unchanged file from the tab's download folder",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const downloadsDir = `${root}/downloads`;
        const attachmentsDir = `${root}/attachments`;
        yield* fs.makeDirectory(downloadsDir);
        yield* fs.writeFileString(`${downloadsDir}/kept`, "a,b");
        yield* fs.writeFileString(`${root}/outside`, "x,y");
        yield* Effect.promise(() => NodeFSP.symlink(`${root}/outside`, `${downloadsDir}/link`));
        const promote = (download: { path: string; sizeBytes?: number }) =>
          Effect.tryPromise({
            try: () =>
              promoteRetainedDownload({
                attachmentsDir,
                downloadsDir,
                threadId: scope.thread.threadId,
                tabId: "tab-1",
                download: { id: "download-1", fileName: "report.csv", sizeBytes: 3, ...download },
              }),
            catch: (cause) => cause as ServerBrowserPage.ServerBrowserOperationError,
          });
        for (const download of [
          { path: `${root}/outside` },
          { path: `${downloadsDir}/../outside` },
          { path: `${downloadsDir}/link` },
          { path: `${downloadsDir}/missing` },
          { path: `${downloadsDir}/kept`, sizeBytes: 2 },
          { path: `${downloadsDir}/kept`, sizeBytes: 51 * 1024 * 1024 },
        ]) {
          expect(yield* promote(download).pipe(Effect.flip), download.path).toMatchObject({
            tag: "PreviewAutomationExecutionError",
          });
        }
        expect(yield* fs.exists(attachmentsDir)).toBe(false);
        const saved = yield* promote({ path: `${downloadsDir}/kept` });
        expect(yield* fs.readFileString(saved.path)).toBe("a,b");
        expect(yield* fs.readDirectory(attachmentsDir)).toEqual([`${saved.id}.csv`]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Jones: the preview tools save a download, hand the tab over, and keep its address out of t3_preview_list",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/private-login" },
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        contexts[0]!.page.emit("download", {
          failure: async () => null,
          delete: async () => {},
          saveAs: (target: string) => NodeFSP.writeFile(target, "a,b"),
          suggestedFilename: () => "report.csv",
          url: () => "https://example.test/report.csv",
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        yield* viewer.input({ type: "releaseControl" });

        const deps = Layer.mergeAll(
          McpToolAccessTestkit.liveThreadsLayer,
          Layer.succeed(Broker.PreviewAutomationBroker, broker),
          Layer.succeed(Manager.PreviewManager, manager),
          Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
          Layer.succeed(ServerConfig.ServerConfig, config),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              enableAgentBrowserAccess: true,
            }),
          }),
        );
        const preview = yield* PreviewStandardToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(deps)),
          ),
        );
        const controls = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
              Layer.provide(deps),
            ),
          ),
        );
        const call = (name: string, input: unknown) =>
          preview.handle(name as "preview_save_download", input as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provide(deps),
            Effect.map((results) => results.at(-1)!.result),
          );
        const listed = controls.handle("t3_preview_list", {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(deps),
          Effect.map(
            (results) =>
              results.at(-1)!.result as {
                sessions: ReadonlyArray<{ tabId: string; navStatus: unknown }>;
              },
          ),
        );
        expect(
          (yield* listed).sessions.find((session) => session.tabId === tabId)?.navStatus,
        ).toMatchObject({ url: "http://localhost:5173/private-login" });

        const saved = (yield* call("preview_save_download", {
          tabId,
          downloadId: offered.id,
        })) as PreviewSavedDownload;
        expect(saved).toMatchObject({ fileName: "report.csv", sizeBytes: 3 });
        expect(yield* fs.readFileString(saved.path)).toBe("a,b");

        expect(yield* call("preview_private_sign_in", { tabId })).toMatchObject({
          tabId,
          url: null,
          privacyMode: "private",
        });
        const hidden = yield* listed;
        expect(JSON.stringify(hidden)).not.toContain("private-login");
        expect(hidden.sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
          _tag: "Idle",
        });
        for (const [name, input] of [
          ["preview_save_download", { tabId, downloadId: offered.id }],
          ["preview_evaluate", { tabId, expression: "document.title" }],
          ["preview_wait_for", { tabId, text: "Welcome" }],
        ] as const) {
          const refused = yield* call(name, input).pipe(Effect.flip);
          expect(refused, name).toMatchObject({
            _tag: "PreviewAutomationControlInterruptedError",
            reason: "privateTakeover",
          });
          expect(refused.message).toContain("Only the user can end this");
        }
      }),
    ).pipe(Effect.provide(layer)),
);
