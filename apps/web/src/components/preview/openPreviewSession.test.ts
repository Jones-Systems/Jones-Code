import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PreviewControlRequiredError,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as browserDefaults from "~/browser/browserDefaults";
import {
  BrowserSettingsReadError,
  openFileInPreview,
  openUrlInPreview,
} from "~/browser/openFileInPreview";
import * as previewRuntime from "~/browser/previewRuntime";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { createBrowserNavigation } from "~/jones/browserSession/navigation";
import {
  browserIdentity,
  resolveSessionState,
  type SessionInput,
} from "~/jones/browserSession/sessionState";
import * as previewState from "~/previewStateStore";
import {
  hostRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import * as entities from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { environmentServerConfigsAtom } from "~/state/server";

import { addBrowserSurface } from "./addBrowserSurface";
import { openDiscoveredPort } from "./openDiscoveredPort";
import { openPreviewSession } from "./openPreviewSession";
import { openTerminalLinkInPreview } from "./openTerminalLinkInPreview";

const { applyPreviewServerSnapshot, readThreadPreviewState, resetPreviewStateForTests } =
  previewState;

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab-1",
  navStatus: {
    _tag: "Loading",
    url: "https://t3.chat/",
    title: "",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-06-11T23:00:00.000Z",
};

beforeEach(() => {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("openPreviewSession", () => {
  it("refreshes the chooser when setup opened after a managed profile was listed", async () => {
    const { environmentId } = threadRef;
    const configs = new Map([
      [environmentId, { environment: { capabilities: { previewManagedProfiles: true } } }],
    ]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation(((atom: Parameters<typeof get>[0]) =>
      atom === environmentServerConfigsAtom ? configs : get(atom)) as typeof get);
    const refresh = vi.spyOn(appAtomRegistry, "refresh").mockImplementation(() => {});
    const busy = new PreviewControlRequiredError({
      tabId: "",
      profileMessage: "Quit Chrome before opening this profile.",
    });
    const result = await openPreviewSession({
      threadRef,
      runtime: "server",
      profileId: "managed-work",
      openPreview: async () => AsyncResult.failure(Cause.fail(busy)),
    });
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(Cause.squash(result.cause)).toBe(busy);
    expect(refresh).toHaveBeenCalledWith(
      previewEnvironment.listProfiles({ environmentId, input: {} }),
    );
    expect(readThreadPreviewState(threadRef).sessions).toEqual({});
  });

  it("duplicates a browser beside its source using its URL, profile, viewport and runtime", async () => {
    const source: PreviewSessionSnapshot = {
      ...snapshot,
      profileId: "work",
      viewport: { _tag: "freeform", width: 800, height: 600 },
      runtime: "server",
    };
    const panels = useRightPanelStore.getState();
    panels.openBrowser(threadRef, source.tabId);
    panels.openBrowser(threadRef, "other-tab");
    const openPreview = vi.fn(async () =>
      AsyncResult.success({ ...source, tabId: "duplicate-tab" }),
    );

    await addBrowserSurface({ threadRef, openPreview, duplicateFrom: source });

    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: "https://t3.chat/",
        profileId: "work",
        viewport: source.viewport,
        runtime: "server",
        zoomFactor: 1,
        colorScheme: "system",
      },
    });
    const state = useRightPanelStore.getState();
    expect(Object.values(state.byThreadKey)[0]?.surfaces.map((surface) => surface.id)).toEqual([
      `browser:${source.tabId}`,
      "browser:duplicate-tab",
      "browser:other-tab",
    ]);
    expect(selectActiveRightPanelSurface(state.byThreadKey, threadRef)?.id).toBe(
      "browser:duplicate-tab",
    );

    const failed = await addBrowserSurface({
      threadRef,
      duplicateFrom: source,
      openPreview: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    expect(failed._tag).toBe("Failure");
    expect(useRightPanelStore.getState().byThreadKey).toBe(state.byThreadKey);

    vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const clientRendered = { ...source, runtime: undefined };
    await addBrowserSurface({ threadRef, openPreview, duplicateFrom: clientRendered });
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId: threadRef.environmentId,
      input: expect.not.objectContaining({ runtime: expect.anything() }),
    });
  });

  it.each(["session", "link"] as const)(
    "does not open a %s with unread settings and uses the saved profile on retry",
    async (entryPoint) => {
      const failure = new Error("Settings read failed");
      vi.spyOn(browserDefaults, "resolveBrowserDefaults").mockRejectedValueOnce(failure);
      const viewport = { _tag: "freeform", width: 1280, height: 720 } as const;
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        browserDefaultViewport: viewport,
        browserDefaultProfileId: "work",
        browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
      });
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
      const input = { openPreview, threadRef, url: "https://t3.chat/" };
      const open = entryPoint === "session" ? openPreviewSession : openUrlInPreview;

      const result = await open(input);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(Cause.squash(result.cause)).toBeInstanceOf(BrowserSettingsReadError);
        expect(Cause.squash(result.cause)).toMatchObject({ cause: failure });
      }
      expect(openPreview).not.toHaveBeenCalled();
      expect(readThreadPreviewState(threadRef).snapshot).toBeNull();
      expect(readThreadPreviewState(threadRef).recentlySeenUrls).toEqual([]);

      await expect(open(input)).resolves.toMatchObject({ _tag: "Success" });
      expect(openPreview).toHaveBeenCalledExactlyOnceWith({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          url: input.url,
          viewport,
          profileId: "work",
        },
      });
    },
  );
});

describe("openUrlInPreview from a link", () => {
  it.each(["link"] as const)(
    "opens a side chat's %s in the parent's browser panel after the pane unmounts",
    async (entryPoint) => {
      const sideChatRef = { ...threadRef, threadId: "side-chat" as ScopedThreadRef["threadId"] };
      const unhost = hostRightPanel(sideChatRef, threadRef);
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
      vi.spyOn(previewRuntime, "isPreviewAvailableFor").mockReturnValue(true);
      vi.spyOn(browserDefaults, "resolveBrowserDefaults").mockImplementation(async () => {
        unhost();
        return browserDefaults.getBrowserDefaults();
      });

      if (entryPoint === "link") {
        await openUrlInPreview({ openPreview, threadRef: sideChatRef, url: "https://t3.chat/" });
      } else {
        await openFileInPreview({
          threadRef: sideChatRef,
          filePath: "/repo/index.html",
          workspaceRoot: "/repo",
          httpBaseUrl: "http://localhost:3000",
          createAssetUrl: async () => {
            unhost();
            return AsyncResult.success({ relativeUrl: "/assets/index.html", expiresAt: 0 });
          },
          openPreview,
        });
      }

      expect(openPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ threadId: threadRef.threadId }),
        }),
      );
      expect(readThreadPreviewState(threadRef).activeTabId).toBe(snapshot.tabId);
      expect(readThreadPreviewState(sideChatRef).sessions).toEqual({});
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
      ).toBe("preview");
    },
  );

  // regression: #16961 a background link open switched the active preview tab
  it("keeps the current tab active for a background open", async () => {
    applyPreviewServerSnapshot(threadRef, { ...snapshot, tabId: "tab-current" });

    await openUrlInPreview({
      openPreview: async () => AsyncResult.success(snapshot),
      threadRef,
      url: "https://t3.chat/",
      background: true,
    });

    const state = readThreadPreviewState(threadRef);
    expect(state.activeTabId).toBe("tab-current");
    expect(Object.keys(state.sessions).toSorted()).toEqual(["tab-1", "tab-current"]);
  });
});

describe("remote browser routing", () => {
  const environmentId = EnvironmentId.make("remote");
  const threadRef = { environmentId, threadId: ThreadId.make(snapshot.threadId) };

  beforeEach(() => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
    vi.spyOn(previewState, "isPreviewSupportedInRuntime").mockReturnValue(true);
  });

  it.each(["native", "stream", "legacy"] as const)(
    "resolves the %s default for new tabs and link opens",
    async (route) => {
      const configs = new Map([
        [
          environmentId,
          { environment: { capabilities: { previewManagedProfiles: route !== "legacy" } } },
        ],
      ]);
      const get = appAtomRegistry.get.bind(appAtomRegistry);
      vi.spyOn(appAtomRegistry, "get").mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === environmentServerConfigsAtom ? configs : get(atom)) as typeof get);
      vi.spyOn(previewRuntime, "rendersServerTabNatively").mockReturnValue(route === "native");
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        browserLinkTarget: "app",
        browserDefaultProfileId: "desktop-work",
        browserProfiles: [{ id: "desktop-work", name: "Work", kind: "persistent" }],
      });
      const openPreview = vi.fn(async (_: { input: { profileId?: string | undefined } }) =>
        AsyncResult.success(snapshot),
      );
      const link = { threadRef, openPreview, url: "https://example.org/" };
      await openPreviewSession(link);
      await openUrlInPreview(link);
      await openTerminalLinkInPreview({
        ...link,
        forceBrowser: false,
        fallbackToBrowser: () => {
          throw new Error("unexpected fallback");
        },
      });
      await openFileInPreview({
        threadRef,
        openPreview,
        filePath: "/repo/index.html",
        workspaceRoot: "/repo",
        httpBaseUrl: "http://localhost:3000",
        createAssetUrl: async () =>
          AsyncResult.success({ relativeUrl: "/assets/index.html", expiresAt: 0 }),
      });
      await openDiscoveredPort({
        threadRef,
        openPreview,
        port: {
          host: "localhost",
          port: 3000,
          url: "http://localhost:3000",
          pid: null,
          processName: null,
          terminal: null,
        },
      });
      await openPreviewSession({
        ...link,
        runtime: "server",
        profileFromOtherHost: "desktop-copy",
      });
      expect(openPreview.mock.calls.map(([call]) => call.input.profileId)).toEqual([
        ...Array(5).fill(route === "stream" ? undefined : "desktop-work"),
        route === "legacy" ? "desktop-copy" : route === "stream" ? undefined : "desktop-work",
      ]);
      await openPreviewSession({
        ...link,
        runtime: "desktop",
        profileFromOtherHost: "server-copy",
      });
      expect(openPreview.mock.calls.at(-1)?.[0].input.profileId).toBe(
        route === "legacy" ? "server-copy" : "desktop-work",
      );
      await openPreviewSession({ ...link, runtime: "server", profileFromOtherHost: "incognito" });
      expect(openPreview.mock.calls.at(-1)?.[0].input.profileId).toBe("incognito");
      await openPreviewSession({ ...link, profileId: "incognito" });
      expect(openPreview.mock.calls.at(-1)?.[0].input.profileId).toBe("incognito");
    },
  );

  it("routes localhost links over the desktop tunnel only for the default profile", async () => {
    const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
    const link = { threadRef, openPreview, url: "http://localhost:3000/" };
    await openUrlInPreview(link);
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.not.objectContaining({ runtime: expect.anything() }),
    });
    await openUrlInPreview({ ...link, profileId: "office" });
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.objectContaining({ runtime: "server", profileId: "office" }),
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      browserDefaultProfileId: "work",
      browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
    });
    await openUrlInPreview(link);
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.objectContaining({ runtime: "server", profileId: "work" }),
    });
  });

  it("keeps links in the opener's runtime even when the target would route elsewhere", async () => {
    const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
    await openUrlInPreview({
      threadRef,
      openPreview,
      url: "https://example.org/",
      runtime: "desktop",
    });
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.not.objectContaining({ runtime: expect.anything() }),
    });
    await openUrlInPreview({
      threadRef,
      openPreview,
      url: "http://localhost:3000/",
      runtime: "server",
    });
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.objectContaining({ runtime: "server" }),
    });
  });

  it("keeps blank, external and named-profile tabs on the remote server", async () => {
    expect(previewRuntime.previewRuntimeFor(environmentId)).toBe("server");
    for (const url of [
      "https://example.org",
      "https://localhost.example.org",
      "https://localhost@example.org",
      "bad input",
    ]) {
      expect(previewRuntime.previewRuntimeFor(environmentId, { url })).toBe("server");
    }
    for (const host of ["localhost", "127.0.0.1", "[::1]", "foo.localhost"]) {
      const url = "http://" + host + ":3000/";
      expect(previewRuntime.previewRuntimeFor(environmentId, { url })).toBeUndefined();
      expect(previewRuntime.previewRuntimeFor(environmentId, { url, managedProfile: true })).toBe(
        "server",
      );
    }
    const openPreview = vi.fn(async () =>
      AsyncResult.failure<never, string>(Cause.fail("offline")),
    );
    await openPreviewSession({
      threadRef,
      openPreview,
      profileId: "office",
      url: "http://localhost:3000",
    });
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ runtime: "server" }) }),
    );
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(false);
    expect(previewRuntime.previewRuntimeFor(environmentId)).toBeUndefined();
  });

  it("does not redirect a failed remote terminal link to the client", async () => {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fallbackToBrowser = vi.fn();
    const openPreview = vi.fn(async () =>
      AsyncResult.failure<never, string>(Cause.fail("offline")),
    );
    await openTerminalLinkInPreview({
      threadRef,
      openPreview,
      url: "https://example.org/",
      fallbackToBrowser,
      forceBrowser: false,
    });
    expect(openPreview).toHaveBeenCalledOnce();
    expect(fallbackToBrowser).not.toHaveBeenCalled();
  });
});

describe("browser session status and navigation", () => {
  const you: PreviewStreamControl = {
    controller: "you",
    canOperate: true,
    generation: 1,
    dialog: null,
  };
  const agent = { ...you, controller: "agent" } as const;
  const base: SessionInput = {
    host: "Mini",
    stream: "fresh",
    control: you,
    privateSignIn: false,
    tunnelHost: null,
  };

  it.each([
    [{ stream: "disconnected", privateSignIn: true }, "Reconnecting to Mini…", "Reconnect"],
    [{ stream: "waiting" }, "Waiting for the first frame…", "Release control"],
    [{ stream: "refreshing" }, "Waiting for a new frame…", "Release control"],
    [{ stream: "stalled" }, "The browser hasn't drawn this page yet", "Reconnect"],
    [{ stream: "stale", privateSignIn: true }, "This picture may be out of date", "Reconnect"],
    [
      { privateSignIn: true, control: { ...you, phase: "releasing-input" } },
      "Private sign-in. Agents can't see this tab.",
      "End private sign-in",
    ],
    [
      { control: { ...you, phase: "releasing-input" } },
      "Handing back. Finishing your input…",
      "Keep control",
    ],
    [
      { control: { ...you, phase: "releasing-navigation" } },
      "Handing back. Waiting for the page…",
      "Keep control",
    ],
    [
      { control: { ...agent, phase: "disconnect-hold" } },
      "Connection dropped. Holding control…",
      "Resume control",
    ],
    [{}, "You have control", "Release control"],
    [
      { control: { ...you, controller: "another-viewer" } },
      "Another viewer has control",
      "Take control",
    ],
    [{ control: agent }, "Agent in control", "Take control"],
    [
      { stream: null, control: null, tunnelHost: "Mac mini" },
      "Agents on Mac mini can't see this tab",
      "Open on Mac mini",
    ],
    [{ control: { ...you, controller: "unclaimed" } }, "Watching", "Take control"],
    [{ control: { ...agent, canOperate: false } }, "Read-only", undefined],
  ] as const)("resolves %j in priority order", (overrides, status, label) => {
    const result = resolveSessionState({ ...base, ...overrides });
    expect(result.status).toBe(status);
    expect(result.label).toBe(label);
    expect(Boolean(result.reason)).toBe(status === "Another viewer has control");
  });

  it("uses the host's profile and engine even if the local profile catalog disagrees", () => {
    const snapshot = {
      threadId: "thread",
      tabId: "tab",
      navStatus: { _tag: "Idle" },
      canGoBack: false,
      canGoForward: false,
      profileId: "work",
      engineLabel: "Chromium",
      updatedAt: "2026-12-12",
    } as const;
    expect(
      browserIdentity({ ...snapshot, profileName: "Office", engine: "Chrome" }, [
        { id: "work", name: "Home" },
      ]),
    ).toEqual({ profile: "Office", engine: "Chrome" });
    expect(
      browserIdentity(
        { ...snapshot, engine: { kind: "managed-chrome", label: " Google Chrome " } },
        [],
      ),
    ).toEqual({ profile: "work", engine: "Google Chrome" });
    expect(
      browserIdentity({ ...snapshot, engine: { kind: "built-in", label: " " } }, []).engine,
    ).toBe("Chromium");
    expect(browserIdentity(snapshot, [])).toEqual({ profile: "work", engine: "Chromium" });
  });

  it.each([{ type: "reload" }, { type: "navigate", url: "http://localhost:3000" }] as const)(
    "takes control before %j and never retries on a later grant",
    async (input) => {
      const navigation = createBrowserNavigation();
      const send = vi.fn(() => true);
      const result = navigation.run(agent, send, input);
      expect(send.mock.calls).toEqual([[{ type: "takeControl" }]]);
      navigation.controlChanged(you);
      expect(await result).toBe(true);
      navigation.controlChanged(you);
      expect(send.mock.calls).toEqual([[{ type: "takeControl" }], [input]]);
      send.mockClear();
      const next = navigation.run(agent, send, input);
      navigation.controlChanged(null);
      navigation.controlChanged(you);
      expect(await next).toBe(false);
      expect(send.mock.calls).toEqual([[{ type: "takeControl" }]]);
    },
  );

  it("does not attempt to take the page from another viewer or operate a read-only stream", async () => {
    const navigation = createBrowserNavigation();
    const send = vi.fn(() => true);
    for (const control of [
      { ...agent, canOperate: false },
      { ...you, controller: "another-viewer" },
      null,
    ] as const) {
      expect(await navigation.run(control, send, { type: "reload" })).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
  });
});
